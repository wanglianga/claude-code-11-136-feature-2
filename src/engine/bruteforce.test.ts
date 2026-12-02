import { describe, expect, it } from 'vitest';
import { compile, compareAutomata, runMatch } from './index';

// 反证用：以基础两路引擎（NFA 模拟）暴力枚举短串，校验比较引擎的结论与最短反例。
// 采用只含小字母表 + 一个“未列字符”的集合，使穷举规模可控。
function accepts(pattern: string, cps: number[]): boolean {
  const c = compile(pattern);
  expect(c.ok).toBe(true);
  const text = cps.map((cp) => String.fromCodePoint(cp)).join('');
  return runMatch(c.compiled!, text, 'nfa').verdict === 'match';
}

const ALPHA = [0x00, 0x0a, 0x61, 0x62, 0x63];

function enumerate(maxLen: number): number[][] {
  const out: number[][] = [[]];
  let frontier: number[][] = [[]];
  for (let len = 1; len <= maxLen; len++) {
    const next: number[][] = [];
    for (const prefix of frontier) {
      for (const cp of ALPHA) next.push([...prefix, cp]);
    }
    // 码点序：按每个串的码点序列做字典序排序。
    next.sort(compareCpSeq);
    out.push(...next);
    frontier = next;
  }
  return out;
}

function compareCpSeq(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

describe('比较引擎 vs 暴力枚举（小字母表）', () => {
  const cases: { left: string; right: string }[] = [
    { left: '(a|b)*', right: '[ab]*' },
    { left: '[ab]*', right: 'a*' },
    { left: '(a|b)*a', right: '[ab]*' },
    { left: 'a|ab', right: 'ab' },
    { left: '(a|b)*a', right: '[ab]*a' },
    { left: '(a|b)*a', right: '[ab]*b' },
    { left: 'ab|ba', right: 'ab' },
    { left: 'a(b|c)', right: 'a[bc]' },
    { left: '(a|b)*', right: 'a*b*' },
  ];

  for (const { left, right } of cases) {
    it(`${left}  vs  ${right}`, () => {
      const l = compile(left).compiled!;
      const r = compile(right).compiled!;
      const res = compareAutomata(
        { source: left, nfa: l.nfa },
        { source: right, nfa: r.nfa },
      );

      // 暴力：找到按长度、再码点序的第一个区分串。
      let expected: number[] | null = null;
      for (const seq of enumerate(6)) {
        if (accepts(left, seq) !== accepts(right, seq)) {
          expected = seq;
          break;
        }
      }

      if (res.status === 'equivalent') {
        expect(expected).toBeNull();
      } else if (res.status === 'different') {
        expect(expected).not.toBeNull();
        // 比较引擎的码点串必须与暴力得到的最短/码点序最小反例一致，
        // 或者在暴力窗口之外更长（若窗口内已找到则必须完全一致）。
        if (expected !== null && expected.length <= 6) {
          expect(res.counterexample!.codePoints).toEqual(expected);
        }
      }
    });
  }
});
