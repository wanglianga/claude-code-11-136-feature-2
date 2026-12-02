// 双表达式整串接受性比较（不依赖捕获 / 替换）。
//
// 实现选择：按需（惰性）成对子集构造。
//  - 把两份 NFA 的字符边端点与代理区边界合成有限字符类（alphabet.ts），
//    类代表取类内最小完整标量；类按代表码点升序排列。
//  - 从两份起态的 ε 闭包对出发，只在需要时计算某个字符类上的迁移。
//    产品状态按 BFS 展开，先得最短串；同长度按字符类顺序展开，先得码点序最小。
//    一旦某个产品状态两侧接受性不同，立即得到反例，不展开无关子集。
//  - 固定左稿时复用 LeftDfaCache：左稿自己的字符类划分、ε 闭包、子集与迁移
//    与会话一起保留，右稿改动只需重新配对；命中的左迁移记为复用，
//    真正新算的左子集/迁移才记为“新增建表工作”（后台未算的表绝不冒充现成）。
//  - 只有全部可达产品状态都查完、队列耗尽且无接受性差异时才返回“等价”；
//    预算先尽返回“未完成”，只报告已检查范围，不用“还没反例”冒充等价。

import { buildCharClasses, hexLabel, scalarLabel, type CharClass } from './alphabet';
import type { Nfa } from './types';

export interface CompareBudget {
  /** 最多检查的产品状态数（含起态）。 */
  maxPairs: number;
  /** 最多新计算的状态迁移数（左右新增合计；缓存命中不计）。 */
  maxTransitions: number;
}

export const DEFAULT_COMPARE_BUDGET: CompareBudget = {
  maxPairs: 20000,
  maxTransitions: 200000,
};

function subsetKey(subset: number[]): string {
  return subset.join(',');
}

/** 对单个 NFA 求 ε 闭包；结果升序去重，可选记忆化。 */
function epsilonClosure(nfa: Nfa, seeds: number[], memo?: Map<string, number[]>): number[] {
  const seedKey = [...new Set(seeds)].sort((a, b) => a - b).join(',');
  if (memo) {
    const hit = memo.get(seedKey);
    if (hit) return hit;
  }
  const seen = new Set<number>(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const s = queue.shift()!;
    for (const edge of nfa.states[s].transitions) {
      if (edge.guard !== null) continue;
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  const out = [...seen].sort((a, b) => a - b);
  memo?.set(seedKey, out);
  return out;
}

interface MachineCounters {
  subsetsBuilt: number;
  transitionsComputed: number;
  transitionsReused: number;
}

/** 惰性子集机：子集与字符类迁移在需要时才建立。 */
class SubsetMachine {
  private readonly subsets = new Map<string, number>();
  private readonly subsetList: number[][] = [];
  private readonly transitions = new Map<string, number>();
  readonly counters: MachineCounters = { subsetsBuilt: 0, transitionsComputed: 0, transitionsReused: 0 };

  constructor(
    private readonly nfa: Nfa,
    private readonly closureMemo?: Map<string, number[]>,
  ) {}

  closure(seeds: number[]): number[] {
    return epsilonClosure(this.nfa, seeds, this.closureMemo);
  }

  idOf(subset: number[]): number {
    const key = subsetKey(subset);
    const existing = this.subsets.get(key);
    if (existing !== undefined) return existing;
    const id = this.subsetList.length;
    this.subsets.set(key, id);
    this.subsetList.push(subset);
    this.counters.subsetsBuilt += 1;
    return id;
  }

  subsetOf(id: number): number[] {
    return this.subsetList[id];
  }

  hasTransition(id: number, classIndex: number): boolean {
    return this.transitions.has(`${id}:${classIndex}`);
  }

  /** 字符类迁移；命中缓存时只记复用，不计新工作量。 */
  step(id: number, classIndex: number, classes: CharClass[]): number {
    const key = `${id}:${classIndex}`;
    const cached = this.transitions.get(key);
    if (cached !== undefined) {
      this.counters.transitionsReused += 1;
      return cached;
    }
    const sample = classes[classIndex].sample;
    const targets = new Set<number>();
    for (const s of this.subsetList[id]) {
      for (const edge of this.nfa.states[s].transitions) {
        if (edge.guard === null) continue;
        if (edge.guard.test(sample)) targets.add(edge.to);
      }
    }
    const closed = this.closure([...targets]);
    const to = this.idOf(closed);
    this.transitions.set(key, to);
    this.counters.transitionsComputed += 1;
    return to;
  }

  snapshot(): MachineCounters {
    return { ...this.counters };
  }
}

/**
 * 固定左稿的会话级缓存：左稿用自己（只由左稿端点切分）的字符类划分，
 * 子集与迁移表在多次比较间保留。右稿改变不会让已算的左迁移失效。
 */
export class LeftDfaCache {
  /** 该缓存对应的左稿源码；复用按源码校验（UI 每次比较会重新编译出新的 NFA 对象）。 */
  readonly source: string;
  readonly nfa: Nfa;
  readonly classes: CharClass[];
  private readonly machine: SubsetMachine;
  private readonly closureMemo = new Map<string, number[]>();
  readonly startId: number;

  constructor(source: string, nfa: Nfa) {
    this.source = source;
    this.nfa = nfa;
    this.classes = buildCharClasses([nfa]);
    this.machine = new SubsetMachine(nfa, this.closureMemo);
    this.startId = this.machine.idOf(this.machine.closure([nfa.start]));
  }

  subsetOf(id: number): number[] {
    return this.machine.subsetOf(id);
  }

  /** 按码点定位左稿自身字符类编号（合并类的代表码点必落在某一类内）。 */
  classIndexFor(cp: number): number {
    const classes = this.classes;
    let lo = 0;
    let hi = classes.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = classes[mid];
      if (cp < c.lo) hi = mid - 1;
      else if (cp > c.hi) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  hasTransitionFor(id: number, cp: number): boolean {
    return this.machine.hasTransition(id, this.classIndexFor(cp));
  }

  /** 消费一个“类别代表码点”，返回闭包后的子集编号。 */
  stepFor(id: number, cp: number): number {
    return this.machine.step(id, this.classIndexFor(cp), this.classes);
  }

  snapshot(): MachineCounters {
    return this.machine.snapshot();
  }
}

export interface ClassInfo extends CharClass {
  /** 该类代表字符是否被左侧某个字符边接受。 */
  leftAccepts: boolean;
  /** 该类代表字符是否被右侧某个字符边接受。 */
  rightAccepts: boolean;
}

export interface SideStep {
  /** 消费该码点前的 ε 闭包活跃集合（NFA 状态 id）。 */
  before: number[];
  /** 消费该码点后（再做闭包）的活跃集合。 */
  after: number[];
  /** 实际接受该码点的字符边标签。 */
  matched: string[];
  /** 本步后活跃集合清空（该侧在此提前死亡）。 */
  dead: boolean;
  /** 消费完该码点后，该前缀是否已被接受。 */
  acceptsHere: boolean;
}

export interface CounterexampleStep {
  /** 1 起的码点序号。 */
  index: number;
  cp: number;
  label: string;
  classIndex: number;
  left: SideStep;
  right: SideStep;
}

export interface Counterexample {
  codePoints: number[];
  /** 反例原文（真实标量串）。 */
  text: string;
  /** 展示串：空串显示 ε，其他按码点标签分隔。 */
  display: string;
  leftAccepts: boolean;
  rightAccepts: boolean;
  classIndices: number[];
  steps: CounterexampleStep[];
  leftNote: string;
  rightNote: string;
}

export interface ReachablePair {
  id: number;
  leftSubset: number[];
  rightSubset: number[];
  leftAccepting: boolean;
  rightAccepting: boolean;
  transitions: { classIndex: number; to: number }[];
}

export interface CompareStats {
  /** 本次新建的产品状态数（含起态）。 */
  pairStates: number;
  /** 本次新计算的状态迁移数（左右都计，缓存命中不计）。 */
  transitionsComputed: number;
  /** 本次命中的左稿缓存迁移数。 */
  leftTransitionsReused: number;
  /** 本次新算的左稿迁移数（新增建表工作）。 */
  leftTransitionsComputed: number;
  /** 本次新建立的左离子集数。 */
  leftSubsetsBuilt: number;
  /** 左稿缓存累计子集数与累计迁移数。 */
  leftCacheSubsetsTotal: number;
  leftCacheTransitionsTotal: number;
  rightTransitionsComputed: number;
  /** 实际出队处理的产品状态数。 */
  exploredPairs: number;
  /** 已建立的产品状态中的最大深度（前缀码点长度）。 */
  maxDepth: number;
}

export type CompareStatus = 'equivalent' | 'different' | 'incomplete';

export interface CompareResult {
  status: CompareStatus;
  leftSource: string;
  rightSource: string;
  classes: ClassInfo[];
  counterexample: Counterexample | null;
  /** 等价时为全部可达产品状态的复算表示；其他状态为空。 */
  reachable: ReachablePair[];
  stats: CompareStats;
  /** 未完成时的说明与已检查范围。 */
  incompleteNote?: string;
  checkedPairs: number;
  /** 合并后的字符类 -> 左稿自身字符类编号（导出自检用）。 */
  leftClassMap: number[];
}

export interface CompareOptions {
  budget?: CompareBudget;
  /** 固定左稿时传入会话缓存；必须由同一左稿 NFA 构造。 */
  leftCache?: LeftDfaCache;
}

function acceptsClass(nfa: Nfa, sample: number): boolean {
  for (const state of nfa.states) {
    for (const edge of state.transitions) {
      if (edge.guard !== null && edge.guard.test(sample)) return true;
    }
  }
  return false;
}

function sideTrace(nfa: Nfa, cps: number[]): { steps: SideStep[]; finalAccept: boolean } {
  let active = epsilonClosure(nfa, [nfa.start]);
  const steps: SideStep[] = [];
  for (const cp of cps) {
    const before = active;
    const targets = new Set<number>();
    const matched: string[] = [];
    for (const s of before) {
      for (const edge of nfa.states[s].transitions) {
        if (edge.guard === null) continue;
        if (edge.guard.test(cp)) {
          targets.add(edge.to);
          if (!matched.includes(edge.guard.label)) matched.push(edge.guard.label);
        }
      }
    }
    const after = targets.size === 0 ? [] : epsilonClosure(nfa, [...targets]);
    steps.push({
      before,
      after,
      matched,
      dead: after.length === 0,
      acceptsHere: after.includes(nfa.accept),
    });
    active = after;
  }
  return { steps, finalAccept: active.includes(nfa.accept) };
}

function failureNote(steps: SideStep[], finalAccept: boolean, total: number): string {
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].dead) {
      return `在第 ${i + 1} 个码点处活跃集合清空（消费后无任何迁移），提前失败`;
    }
  }
  if (!finalAccept) {
    return `消费完全部 ${total} 个码点后，接受态不在活跃集合中`;
  }
  return '整串被接受';
}

function buildCounterexample(
  leftNfa: Nfa,
  rightNfa: Nfa,
  cps: number[],
  classIndices: number[],
): Counterexample {
  const l = sideTrace(leftNfa, cps);
  const r = sideTrace(rightNfa, cps);
  const steps: CounterexampleStep[] = cps.map((cp, i) => ({
    index: i + 1,
    cp,
    label: scalarLabel(cp),
    classIndex: classIndices[i],
    left: l.steps[i],
    right: r.steps[i],
  }));
  const text = cps.map((cp) => String.fromCodePoint(cp)).join('');
  return {
    codePoints: [...cps],
    text,
    display: cps.length === 0 ? 'ε（空串）' : cps.map(scalarLabel).join(' '),
    leftAccepts: l.finalAccept,
    rightAccepts: r.finalAccept,
    classIndices: [...classIndices],
    steps,
    leftNote: failureNote(l.steps, l.finalAccept, cps.length),
    rightNote: failureNote(r.steps, r.finalAccept, cps.length),
  };
}

interface MachineNode {
  id: number;
  leftId: number;
  rightId: number;
  leftAccepting: boolean;
  rightAccepting: boolean;
  parent: number;
  viaClass: number | null;
  depth: number;
}

function prefixClasses(nodes: MachineNode[], id: number): number[] {
  const out: number[] = [];
  let cur = nodes[id];
  while (cur.parent >= 0 && cur.viaClass !== null) {
    out.push(cur.viaClass);
    cur = nodes[cur.parent];
  }
  return out.reverse();
}

export function compareAutomata(
  left: { source: string; nfa: Nfa },
  right: { source: string; nfa: Nfa },
  opts: CompareOptions = {},
): CompareResult {
  const budget = opts.budget ?? DEFAULT_COMPARE_BUDGET;
  const leftCache =
    opts.leftCache && opts.leftCache.source === left.source ? opts.leftCache : new LeftDfaCache(left.source, left.nfa);
  const baseClasses = buildCharClasses([left.nfa, right.nfa]);
  const classes: ClassInfo[] = baseClasses.map((c) => ({
    ...c,
    leftAccepts: acceptsClass(left.nfa, c.sample),
    rightAccepts: acceptsClass(right.nfa, c.sample),
  }));
  const leftClassMap = classes.map((c) => leftCache.classIndexFor(c.sample));

  const before = leftCache.snapshot();
  const rightMachine = new SubsetMachine(right.nfa, new Map<string, number[]>());
  const rightStart = rightMachine.idOf(rightMachine.closure([right.nfa.start]));
  const leftStart = leftCache.startId;

  const startLeftAccept = leftCache.subsetOf(leftStart).includes(left.nfa.accept);
  const startRightAccept = rightMachine.subsetOf(rightStart).includes(right.nfa.accept);

  const nodes: MachineNode[] = [
    {
      id: 0,
      leftId: leftStart,
      rightId: rightStart,
      leftAccepting: startLeftAccept,
      rightAccepting: startRightAccept,
      parent: -1,
      viaClass: null,
      depth: 0,
    },
  ];
  const visited = new Map<string, number>([[`${leftStart}|${rightStart}`, 0]]);
  const queue = [0];
  const edges: { classIndex: number; to: number }[][] = [[]];

  const makeStats = (exploredPairs: number, maxDepth: number): CompareStats => {
    const after = leftCache.snapshot();
    const right = rightMachine.snapshot();
    return {
      pairStates: nodes.length,
      transitionsComputed:
        after.transitionsComputed - before.transitionsComputed + right.transitionsComputed,
      leftTransitionsReused: after.transitionsReused - before.transitionsReused,
      leftTransitionsComputed: after.transitionsComputed - before.transitionsComputed,
      leftSubsetsBuilt: after.subsetsBuilt - before.subsetsBuilt,
      leftCacheSubsetsTotal: after.subsetsBuilt,
      leftCacheTransitionsTotal: after.transitionsComputed,
      rightTransitionsComputed: right.transitionsComputed,
      exploredPairs,
      maxDepth,
    };
  };

  // 空串先判：起态产品状态若接受性不同，反例就是空串，不展开任何迁移。
  if (startLeftAccept !== startRightAccept) {
    return {
      status: 'different',
      leftSource: left.source,
      rightSource: right.source,
      classes,
      counterexample: buildCounterexample(left.nfa, right.nfa, [], []),
      reachable: [],
      stats: makeStats(1, 0),
      checkedPairs: 1,
      leftClassMap,
    };
  }

  let explored = 0;
  let maxDepth = 0;
  let incompleteNote: string | undefined;
  let foundParent = -1;
  let foundClass = -1;

  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    const node = nodes[nodeId];
    explored += 1;
    maxDepth = Math.max(maxDepth, node.depth);

    for (let ci = 0; ci < classes.length; ci++) {
      const lci = leftClassMap[ci];
      if (lci < 0) {
        incompleteNote = `内部错误：合并字符类 #${ci} 无法映射回左稿字符类，停止`;
        break;
      }
      const newLeft = !leftCache.hasTransitionFor(node.leftId, classes[ci].sample);
      const newRight = !rightMachine.hasTransition(node.rightId, ci);
      const newWork = leftCache.snapshot().transitionsComputed - before.transitionsComputed +
        rightMachine.snapshot().transitionsComputed;
      if (newWork + (newLeft ? 1 : 0) + (newRight ? 1 : 0) > budget.maxTransitions) {
        incompleteNote = `迁移预算 ${budget.maxTransitions} 先尽：已检查 ${explored} 个产品状态，尚未覆盖全部可达配对`;
        break;
      }

      const nl = leftCache.stepFor(node.leftId, classes[ci].sample);
      const nr = rightMachine.step(node.rightId, ci, classes);
      const acceptL = leftCache.subsetOf(nl).includes(left.nfa.accept);
      const acceptR = rightMachine.subsetOf(nr).includes(right.nfa.accept);

      if (acceptL !== acceptR) {
        foundParent = nodeId;
        foundClass = ci;
        break;
      }

      const childKey = `${nl}|${nr}`;
      const seenChild = visited.get(childKey);
      if (seenChild !== undefined) {
        edges[nodeId].push({ classIndex: ci, to: seenChild });
        continue;
      }
      if (nodes.length >= budget.maxPairs) {
        incompleteNote = `产品状态预算 ${budget.maxPairs} 先尽：已检查 ${explored} 个配对，尚未覆盖全部可达配对`;
        break;
      }
      const childId = nodes.length;
      nodes.push({
        id: childId,
        leftId: nl,
        rightId: nr,
        leftAccepting: acceptL,
        rightAccepting: acceptR,
        parent: nodeId,
        viaClass: ci,
        depth: node.depth + 1,
      });
      visited.set(childKey, childId);
      edges.push([]);
      edges[nodeId].push({ classIndex: ci, to: childId });
      queue.push(childId);
      maxDepth = Math.max(maxDepth, node.depth + 1);
    }
    if (foundParent >= 0 || incompleteNote !== undefined) break;
  }

  const stats = makeStats(explored, maxDepth);

  if (foundParent >= 0) {
    const pathClasses = [...prefixClasses(nodes, foundParent), foundClass];
    const cps = pathClasses.map((ci) => classes[ci].sample);
    return {
      status: 'different',
      leftSource: left.source,
      rightSource: right.source,
      classes,
      counterexample: buildCounterexample(left.nfa, right.nfa, cps, pathClasses),
      reachable: [],
      stats,
      checkedPairs: explored,
      leftClassMap,
    };
  }

  if (incompleteNote !== undefined) {
    return {
      status: 'incomplete',
      leftSource: left.source,
      rightSource: right.source,
      classes,
      counterexample: null,
      reachable: [],
      stats,
      incompleteNote,
      checkedPairs: explored,
      leftClassMap,
    };
  }

  // 队列耗尽：所有可达产品状态都已检查且无接受性差异，才可以称等价。
  return {
    status: 'equivalent',
    leftSource: left.source,
    rightSource: right.source,
    classes,
    counterexample: null,
    reachable: nodes.map((n) => ({
      id: n.id,
      leftSubset: leftCache.subsetOf(n.leftId),
      rightSubset: rightMachine.subsetOf(n.rightId),
      leftAccepting: n.leftAccepting,
      rightAccepting: n.rightAccepting,
      transitions: edges[n.id] ?? [],
    })),
    stats,
    checkedPairs: explored,
    leftClassMap,
  };
}

export function escapeCodePoints(cps: number[]): string {
  if (cps.length === 0) return 'ε';
  return cps
    .map((cp) => (cp < 0x20 || cp === 0x7f || cp > 0xffff ? hexLabel(cp) : String.fromCodePoint(cp)))
    .join(' ');
}
