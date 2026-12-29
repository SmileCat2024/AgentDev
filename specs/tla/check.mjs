// Run each model in a private directory. Faults are applied only to temporary copies.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Each fault is [expectedProperty, exactSourceLine, replacement]. The source
// line must occur exactly once in the model so the injection site is unambiguous.
const cases = {
  ThreadSuccession: [
    ['NoInputLoss', 'UNCHANGED <<accepted, inbox, consumed, taken>>', "inbox' = {} /\\ UNCHANGED <<accepted, consumed, taken>>"],
    ['CommitBoundary', 'Commit ==\n  /\\ phase = "ready"', 'Commit ==\n  /\\ phase # "open"'],
    ['NoDoubleConsume', '  /\\ head \\in writers /\\ i \\in inbox', '  /\\ head \\in writers /\\ (i \\in inbox \\/ i \\in consumed)'],
  ],
  RuntimeRecovery: [
    ['Fence', 'pending \\in authority', 'phase = "running"'],
  ],
  ToolOutcome: [
    ['NoSilentRepeat', 'status[c] = "started" /\\ effects[c] = 0',
      '(status[c] = "started" /\\ effects[c] = 0) \\/ (status[c] = "unknown" /\\ effects[c] = 1)'],
  ],
  EventProjection: [
    ['PrefixEquivalent', 'Apply(xs[Len(xs)], Replay(SubSeq(xs, 1, Len(xs)-1)))',
      'Apply(xs[1], Replay(Tail(xs)))'],
    ['ArchivedBoundary', '/\\ (Reference(log).archived => e \\in {"unarchive", "delete"})', '/\\ TRUE'],
    ['DeleteTerminal', '/\\ ~Reference(log).deleted', '/\\ TRUE'],
  ],
  FeatureReferences: [
    ['ViewSource', 'IF proven THEN Len(versions) ELSE 0', 'Len(versions)'],
    ['HistoricalDecision', 'Append(decisions, [rev |-> revision, state |-> view])',
      'Append(decisions, [rev |-> 1, state |-> view])'],
  ],
  ThreadOwnedPersistence: [
    ['Isolation', '!["branch"] = Initial("branch")', '!["branch"] = Initial("branch"), !["root"].phase = "preparing"'],
  ],
  MessageBlocks: [
    ['StableIdentity', 'THEN {"E"} ELSE {}', 'THEN {"A","E"} ELSE {}'],
    ['OriginAcyclic', 'parents == IF folded THEN {"B"}', 'parents == IF folded THEN {"X"}'],
    ['ReplayExact', 'base == xs[start].ids', 'base == IF xs[start].ids = ADC THEN <<"A","C","D">> ELSE xs[start].ids'],
    ['Arrangement', 'PublishedIds == proposal', 'PublishedIds == ABC'],
    ['DecisionReconstructible', 'Historical(n) == Replay(log,n)', 'Historical(n) == Replay(log,Len(log))'],
    ['RequestCut', 'at |-> flight', 'at |-> IF log[Len(log)].op = "input" THEN Len(log) ELSE flight'],
    ['ReplayExact', `  /\\ live' = Append(live,b)`, `  /\\ live' = Append(live,"E")`],
    ['NoDuplicateSessionBlocks', '  /\\ b \\in {"B","E"} /\\ b \\notin {live[i] : i \\in DOMAIN live}\n', '  /\\ b \\in {"B","E"}\n'],
    ['ReplayExact', `  /\\ UNCHANGED <<log,live,flight,audit>>\nCancel ==`, `  /\\ live' = ids /\\ UNCHANGED <<log,flight,audit>>\nCancel ==`],
  ],
};
const args = process.argv.slice(2);
const controls = args.includes('--controls');
const names = args.filter(arg => arg !== '--controls');
if (!names.length) names.push(...Object.keys(cases));
if (!process.env.TLA2TOOLS_JAR || names.some(name => !Object.hasOwn(cases, name))) {
  throw new Error('Set TLA2TOOLS_JAR and run node specs/tla/check.mjs [--controls] [Model ...]');
}
const jar = resolve(process.env.TLA2TOOLS_JAR);
const read = file => readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function run(name, fault) {
  const cfg = read(`${name}.cfg`);
  let source = read(`${name}.tla`);
  const [expected, before, after] = fault ?? [];
  if (fault) {
    if (source.split(before).length !== 2) throw new Error(`${expected}: expected one fault site`);
    source = source.replace(before, after);
  }
  const id = createHash('sha256').update(source).update('\0').update(cfg).digest('hex').slice(0, 12);
  const cwd = mkdtempSync(join(tmpdir(), 'adv-tlc-'));
  try {
    writeFileSync(join(cwd, `${name}.tla`), source);
    writeFileSync(join(cwd, `${name}.cfg`), cfg);
    const result = spawnSync('java', ['-XX:+UseParallelGC', '-Xmx512m', '-cp', jar,
      'tlc2.TLC', '-workers', '1', '-fp', process.env.TLA_FP || '1', '-config', `${name}.cfg`, `${name}.tla`],
      { cwd, encoding: 'utf8', windowsHide: true });
    if (result.error) throw result.error;
    const text = result.stdout + result.stderr;
    const summary = text.match(/[\d,]+ states generated, [\d,]+ distinct states found, 0 states left on queue\./)?.[0];
    const depth = text.match(/depth of the complete state graph search is (\d+)/)?.[1];
    const ok = fault
      ? result.status > 0 && text.includes(` ${expected} is violated.`) && text.includes('State 2:')
      : result.status === 0 && summary && depth && text.includes('Model checking completed. No error has been found.');
    console.log(`${name} ${id} ${text.split(/\r?\n/)[0]} exit=${result.status} ${expected ?? 'baseline'} ${ok ? 'OK' : 'FAILED'}`);
    if (fault || !ok) console.log(text);
    else console.log(`${summary} depth=${depth}`);
    if (!ok) process.exitCode = 1;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
for (const name of names) run(name);
if (controls) for (const name of names) for (const fault of cases[name]) run(name, fault);
