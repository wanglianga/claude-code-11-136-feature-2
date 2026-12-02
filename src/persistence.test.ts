import { describe, expect, it } from 'vitest';
import { buildExport, parseImport, ImportValidationError, buildCompareExport } from './persistence';
import { compile, runMatch, compareAutomata } from './engine/index';

const base = {
  name: '实验A',
  pattern: '(a|aa)*b',
  input: 'aaaab',
  engine: 'nfa' as const,
  budget: { maxEvents: 1234, maxExpansions: 5678 },
};

describe('工程导入导出', () => {
  it('导出文件含原文、输入与执行设置，不含任何执行结果', () => {
    const file = buildExport(base);
    expect(file.format).toBe('regex-lab-experiment');
    expect(file.version).toBe(1);
    expect(file.experiment.pattern).toBe('(a|aa)*b');
    expect(file.experiment.input).toBe('aaaab');
    expect(file.experiment.engine).toBe('nfa');
    expect(file.experiment.budget).toEqual({ maxEvents: 1234, maxExpansions: 5678 });
    expect(JSON.stringify(file)).not.toContain('verdict');
    expect(JSON.stringify(file)).not.toContain('events');
  });

  it('导入后按同一语义重新计算，结论与原始设置一致', () => {
    const file = buildExport(base);
    const exp = parseImport(JSON.stringify(file));
    const c = compile(exp.pattern);
    expect(c.ok).toBe(true);
    const r = runMatch(c.compiled!, exp.input, exp.engine, exp.budget);
    // aaaab 可被 (a|aa)* 消费四个 a 后由 b 收尾 => 匹配
    expect(r.verdict).toBe('match');
    expect(exp.engine).toBe('nfa');
    expect(exp.budget).toEqual({ maxEvents: 1234, maxExpansions: 5678 });
  });

  it('非法 JSON / 错误标识 / 字段类型错误均被拒绝', () => {
    expect(() => parseImport('not-json{')).toThrow(ImportValidationError);
    expect(() => parseImport(JSON.stringify({ format: 'other' }))).toThrow(ImportValidationError);
    expect(() => parseImport(JSON.stringify({ format: 'regex-lab-experiment', version: 9 }))).toThrow(
      ImportValidationError,
    );
    expect(() =>
      parseImport(
        JSON.stringify({ format: 'regex-lab-experiment', version: 1, experiment: { pattern: 1, input: '', engine: 'nfa' } }),
      ),
    ).toThrow(ImportValidationError);
    expect(() =>
      parseImport(
        JSON.stringify({
          format: 'regex-lab-experiment',
          version: 1,
          experiment: { pattern: '', input: '', engine: 'regexp' },
        }),
      ),
    ).toThrow(ImportValidationError);
  });

  it('预算字段缺失或非法时回退默认值而非崩溃', () => {
    const exp = parseImport(
      JSON.stringify({
        format: 'regex-lab-experiment',
        version: 1,
        experiment: { name: 'x', pattern: 'a', input: 'a', engine: 'backtrack' },
      }),
    );
    expect(exp.budget.maxEvents).toBeGreaterThan(0);
    expect(exp.budget.maxExpansions).toBeGreaterThan(0);
  });

  it('空表达式（空串语言）也能完整往返', () => {
    const file = buildExport({ ...base, pattern: '', input: '', engine: 'backtrack' });
    const exp = parseImport(JSON.stringify(file));
    const c = compile(exp.pattern);
    expect(c.ok).toBe(true);
    expect(runMatch(c.compiled!, '', 'backtrack').verdict).toBe('match');
    expect(runMatch(c.compiled!, 'x', 'backtrack').verdict).toBe('reject');
  });
});

describe('等价比较材料导出', () => {
  const cmp = (left: string, right: string) => {
    const l = compile(left).compiled!;
    const r = compile(right).compiled!;
    return compareAutomata({ source: left, nfa: l.nfa }, { source: right, nfa: r.nfa });
  };

  it('不等价导出含实际反例与逐码点两侧轨迹', () => {
    const file = buildCompareExport(cmp('[ab]*', 'a*'), '最短反例');
    expect(file.format).toBe('regex-lab-comparison');
    expect(file.status).toBe('different');
    expect(file.counterexample).not.toBeNull();
    expect(file.counterexample!.codePoints).toEqual(['U+0062']);
    expect(file.counterexample!.steps).toHaveLength(1);
    expect(file.charClasses.length).toBeGreaterThan(0);
    expect(file.charClasses.every((c) => c.sample.startsWith('U+'))).toBe(true);
  });

  it('等价导出含完整可达覆盖', () => {
    const file = buildCompareExport(cmp('(a|b)*', '[ab]*'), '等价');
    expect(file.status).toBe('equivalent');
    expect(file.reachable.length).toBeGreaterThan(0);
    // 每个可达状态的每个字符类都有迁移，才是完整覆盖。
    for (const p of file.reachable) {
      expect(p.transitions.length).toBe(file.charClasses.length);
    }
  });

  it('未完成导出写明原因与已检查范围', () => {
    const l = compile('(a|b)*a').compiled!;
    const r = compile('[ab]*a').compiled!;
    const res = compareAutomata(
      { source: '(a|b)*a', nfa: l.nfa },
      { source: '[ab]*a', nfa: r.nfa },
      { budget: { maxPairs: 2, maxTransitions: 1 } },
    );
    const file = buildCompareExport(res, '未完成');
    expect(file.status).toBe('incomplete');
    expect(file.incompleteNote).toBeTruthy();
    expect(file.checkedPairs).toBeGreaterThanOrEqual(1);
    expect(file.counterexample).toBeNull();
    expect(file.reachable).toHaveLength(0);
  });
});
