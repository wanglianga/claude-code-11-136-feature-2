import { describe, expect, it } from 'vitest';
import { compile } from './index';
import {
  compareAutomata,
  LeftDfaCache,
  DEFAULT_COMPARE_BUDGET,
} from './equivalence';
import { buildCharClasses, verifyPartition } from './alphabet';
import type { CompiledRegex } from './index';

function comp(pattern: string): CompiledRegex {
  const c = compile(pattern);
  expect(c.ok).toBe(true);
  return c.compiled!;
}

const pair = (left: string, right: string, opts = {}) => {
  const l = comp(left);
  const r = comp(right);
  return compareAutomata({ source: left, nfa: l.nfa }, { source: right, nfa: r.nfa }, opts);
};

describe('有限字符类划分', () => {
  it('覆盖全部标量并排除代理项', () => {
    const c = comp('a');
    const classes = buildCharClasses([c.nfa]);
    expect(verifyPartition(classes)).toBe(true);
    for (const cl of classes) {
      expect(cl.sample).toBeLessThanOrEqual(cl.hi);
      expect(cl.sample).toBeGreaterThanOrEqual(cl.lo);
    }
  });

  it('未在字面量中出现的字符单独成类', () => {
    const classes = buildCharClasses([comp('a').nfa]);
    // 至少有 {a} 与其余标量（含 0 / 98 / ...）。
    const aClass = classes.find((cl) => cl.lo === 0x61 && cl.hi === 0x61)!;
    expect(aClass).toBeTruthy();
    expect(classes.some((cl) => cl.sample === 0)).toBe(true);
    expect(classes.some((cl) => cl.sample === 0x62)).toBe(true);
    // 代理区没有任何类。
    expect(classes.every((cl) => cl.lo < 0xd800 || cl.lo > 0xdfff)).toBe(true);
    expect(classes.every((cl) => cl.hi < 0xd800 || cl.hi > 0xdfff)).toBe(true);
  });

  it('点号与 [a] 合并后仍保留未列字符类', () => {
    const classes = buildCharClasses([comp('.').nfa, comp('[a]').nfa]);
    expect(verifyPartition(classes)).toBe(true);
    expect(classes.some((cl) => cl.sample === 0)).toBe(true);
    // 辅助平面仍在同一“未列字符”类内，代表取该类最小标量（如 U+E000 之后）。
    expect(classes.some((cl) => cl.hi > 0xffff)).toBe(true);
  });
});

describe('整串等价比较', () => {
  it('(a|b)* 与 [ab]* 等价，且只有查完所有产品状态才宣告等价', () => {
    const r = pair('(a|b)*', '[ab]*');
    expect(r.status).toBe('equivalent');
    expect(r.counterexample).toBeNull();
    expect(r.reachable.length).toBeGreaterThan(0);
    // 每个可达产品状态两侧接受性一致。
    expect(r.reachable.every((p) => p.leftAccepting === p.rightAccepting)).toBe(true);
    // 每个可达产品状态的每个字符类迁移都已展开。
    for (const p of r.reachable) {
      expect(p.transitions.length).toBe(r.classes.length);
    }
  });

  it('[ab]* 与 a* 的最短反例是 b', () => {
    const r = pair('[ab]*', 'a*');
    expect(r.status).toBe('different');
    const ce = r.counterexample!;
    expect(ce.codePoints).toEqual([0x62]);
    expect(ce.leftAccepts).toBe(true);
    expect(ce.rightAccepts).toBe(false);
    expect(ce.steps.length).toBe(1);
    // 最短优先：长度 1；同时没有更小的码点能区分。
    expect(ce.codePoints.length).toBe(1);
  });

  it('(a|b)*a 与 [ab]* 的空串反例在起态立即得到，不展开迁移', () => {
    const r = pair('(a|b)*a', '[ab]*');
    expect(r.status).toBe('different');
    const ce = r.counterexample!;
    expect(ce.codePoints).toEqual([]);
    expect(ce.display).toContain('空串');
    expect(ce.leftAccepts).toBe(false);
    expect(ce.rightAccepts).toBe(true);
    expect(r.stats.pairStates).toBe(1);
    expect(r.stats.transitionsComputed).toBe(0);
    expect(r.checkedPairs).toBe(1);
  });

  it('点号与 [a] 的差异落在未列字符（最小码点 U+0000）', () => {
    const r = pair('.', '[a]');
    expect(r.status).toBe('different');
    const ce = r.counterexample!;
    expect(ce.codePoints).toEqual([0x00]);
    expect(ce.leftAccepts).toBe(true);
    expect(ce.rightAccepts).toBe(false);
    expect(ce.leftNote).toContain('整串被接受');
  });

  it('反例逐码点给出两侧接受性与失败原因', () => {
    const r = pair('a|ab', 'ab');
    // a 被左稿接受、右稿拒绝（右稿需要 ab 才能耗尽）。
    expect(r.status).toBe('different');
    const ce = r.counterexample!;
    expect(ce.codePoints).toEqual([0x61]);
    expect(ce.leftAccepts).toBe(true);
    expect(ce.rightAccepts).toBe(false);
    expect(ce.steps[0].left.acceptsHere).toBe(true);
    expect(ce.steps[0].right.after.length).toBeGreaterThan(0);
    // 右稿消费 a 后未清空，只是输入耗尽时接受态不在集合。
    expect(ce.rightNote).toContain('接受态不在活跃集合');
  });

  it('相同语言的不同写法（转义/集合）等价', () => {
    expect(pair('\\(a\\)', '\\(a\\)').status).toBe('equivalent');
    expect(pair('[a-c]', '[abc]').status).toBe('equivalent');
  });

  it('预算先尽标注未完成，不冒充等价', () => {
    const r = pair('(a|b)*a', '[ab]*a', { budget: { maxPairs: 2, maxTransitions: 1 } });
    expect(r.status).toBe('incomplete');
    expect(r.incompleteNote).toBeTruthy();
    expect(r.counterexample).toBeNull();
    expect(r.checkedPairs).toBeGreaterThanOrEqual(1);
  });

  it('默认预算下 (a|b)*a 与 [ab]*a 等价', () => {
    const r = pair('(a|b)*a', '[ab]*a');
    expect(r.status).toBe('equivalent');
  });

  it('固定左稿比较时复用到过的左迁移，并报告新增建表工作', () => {
    const left = comp('(a|b)*a');
    const cache = new LeftDfaCache('(a|b)*a', left.nfa);
    const rightA = comp('[ab]*a');
    const rightB = comp('[ab]*b');
    const r1 = compareAutomata(
      { source: '(a|b)*a', nfa: left.nfa },
      { source: '[ab]*a', nfa: rightA.nfa },
      { leftCache: cache },
    );
    // 第一次比较把左稿相关子集/迁移建起来。
    const builtAfterFirst = r1.stats.leftCacheTransitionsTotal;
    expect(builtAfterFirst).toBeGreaterThan(0);
    expect(r1.stats.leftTransitionsComputed).toBe(builtAfterFirst);

    const r2 = compareAutomata(
      { source: '(a|b)*a', nfa: left.nfa },
      { source: '[ab]*b', nfa: rightB.nfa },
      { leftCache: cache, budget: DEFAULT_COMPARE_BUDGET },
    );
    // 第二次比较：左迁移已复用，新增工作主要来自右稿与少量新左子集。
    expect(r2.stats.leftTransitionsReused).toBeGreaterThan(0);
    expect(r2.stats.leftTransitionsComputed).toBe(0);
    expect(r2.stats.leftSubsetsBuilt).toBe(0);
    // 左稿累计表规模不因第二次比较被重复建表而暴涨。
    expect(r2.stats.leftCacheTransitionsTotal).toBe(r1.stats.leftCacheTransitionsTotal);
  });
});
