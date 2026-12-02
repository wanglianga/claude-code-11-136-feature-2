// 有限字符类：把两份表达式所有字符边（字面量、集合、点号）的端点合并，
// 切成互不重叠的字符类，并保留“未在字面量中出现的字符”所在的类。
//
// 关键约束：代理项 (D800..DFFF) 不是 Unicode 标量，不属于字母表。
// 点号写作 [0,D7FF] ∪ [E000,10FFFF]，端点切分把代理项区间单独空出并丢弃。
// 与用户例句无关：即使两份只写了 [a]，仍会得到 {a} 与“其余全部标量”类，
// 因此比较从未出现过的字符不需要用户先输入它。

import type { Nfa } from './types';
import { MAX_SCALAR, SURROGATE_HI, SURROGATE_LO } from './types';
import { isSurrogate } from './utf';

export interface CharClass {
  index: number;
  /** 闭区间 [lo, hi]，均落在 Unicode 标量范围内。 */
  lo: number;
  hi: number;
  /** 一个完整标量代表码点（类内最小标量），用于构造区分串。 */
  sample: number;
  /** 展示标签。 */
  label: string;
  /** 任一字符边是否接受该类代表字符（该字符是否在字符类/字面量中出现）。 */
  listed: boolean;
}

/**
 * 按端点切分构建有限字符类。返回的类按 sample 升序排列，
 * 这正是 BFS “先最短、再码点序最小”所需的字符顺序。
 */
export function buildCharClasses(nfas: Nfa[]): CharClass[] {
  const bounds = new Set<number>([0, MAX_SCALAR + 1, SURROGATE_LO, SURROGATE_HI + 1]);
  for (const nfa of nfas) {
    for (const state of nfa.states) {
      for (const edge of state.transitions) {
        if (edge.guard === null) continue;
        for (const r of edge.guard.ranges) {
          bounds.add(r.lo);
          bounds.add(r.hi + 1);
        }
      }
    }
  }
  const sorted = [...bounds].filter((b) => b >= 0 && b <= MAX_SCALAR + 1).sort((a, b) => a - b);

  const classes: CharClass[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const lo = sorted[i];
    const hi = Math.min(sorted[i + 1] - 1, MAX_SCALAR);
    if (lo > hi) continue;
    // 纯代理项区间不产生任何标量，整个类丢弃：代理项不属于字母表。
    if (isSurrogate(lo) && isSurrogate(hi)) continue;
    // 若切分边界缺失导致区间跨入代理区，收缩到代理区之前的标量段。
    const scalarHi = lo <= SURROGATE_LO - 1 && hi >= SURROGATE_LO ? SURROGATE_LO - 1 : hi;
    if (isSurrogate(scalarHi) || (lo >= SURROGATE_LO && lo <= SURROGATE_HI)) continue;
    const sample = lo;
    if (sample > scalarHi) continue;
    classes.push({
      index: classes.length,
      lo,
      hi: scalarHi,
      sample,
      label: classLabel(lo, scalarHi),
      listed: false, // 由下面的覆盖检查填充
    });
  }

  // 标注哪些类的代表字符被任一字符边接受（用于界面区分“字面量/点号覆盖”与“未列字符”）。
  for (const c of classes) {
    let listed = false;
    for (const nfa of nfas) {
      for (const state of nfa.states) {
        for (const edge of state.transitions) {
          if (edge.guard !== null && edge.guard.test(c.sample)) {
            listed = true;
            break;
          }
        }
        if (listed) break;
      }
      if (listed) break;
    }
    c.listed = listed;
  }
  return classes;
}

function classLabel(lo: number, hi: number): string {
  const a = scalarLabel(lo);
  if (lo === hi) return a;
  return `${a}..${scalarLabel(hi)}`;
}

export function scalarLabel(cp: number): string {
  if (cp > 0xffff || cp < 0x20 || cp === 0x7f) {
    return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
  }
  return String.fromCodePoint(cp);
}

export function hexLabel(cp: number): string {
  return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * 自检：所有类按升序覆盖全部标量，除代理区外无空隙；每个 sample 都是标量。
 * 仅测试与导出检查使用。
 */
export function verifyPartition(classes: CharClass[]): boolean {
  let next = 0;
  for (const c of classes) {
    if (c.lo !== next) return false;
    if (isSurrogate(c.sample) || isSurrogate(c.hi)) return false;
    if (c.sample > c.hi) return false;
    next = c.hi + 1;
    // 跨过被丢弃的代理区。
    if (next >= SURROGATE_LO && next <= SURROGATE_HI) next = SURROGATE_HI + 1;
  }
  return next === MAX_SCALAR + 1;
}
