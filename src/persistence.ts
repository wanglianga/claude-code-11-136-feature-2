// 工程导入导出：导出 JSON 含原文（表达式）、输入与执行设置；
// 导入只做结构校验，加载后由匹配引擎按同一语义重新计算，不携带任何旧结果。

import type { EngineKind, MatchBudget } from './engine/types';
import { DEFAULT_BUDGET } from './engine/types';
import type { CompareBudget, CompareResult } from './engine/equivalence';
import { newId, type SavedExperiment } from './db';

export interface ExportFile {
  format: 'regex-lab-experiment';
  version: 1;
  exportedAt: string;
  experiment: {
    name: string;
    pattern: string;
    input: string;
    engine: EngineKind;
    budget: MatchBudget;
  };
}

export function buildExport(exp: Omit<SavedExperiment, 'id' | 'createdAt' | 'updatedAt'>): ExportFile {
  return {
    format: 'regex-lab-experiment',
    version: 1,
    exportedAt: new Date().toISOString(),
    experiment: {
      name: exp.name,
      pattern: exp.pattern,
      input: exp.input,
      engine: exp.engine,
      budget: exp.budget,
    },
  };
}

export class ImportValidationError extends Error {}

export function parseImport(text: string): SavedExperiment {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ImportValidationError('文件不是合法 JSON，无法导入');
  }
  const obj = data as Partial<ExportFile>;
  if (!obj || obj.format !== 'regex-lab-experiment' || obj.version !== 1) {
    throw new ImportValidationError('缺少 format/version 标识，不是本实验台导出的工程文件');
  }
  const e = obj.experiment as ExportFile['experiment'] | undefined;
  if (!e || typeof e !== 'object') throw new ImportValidationError('缺少 experiment 字段');
  if (typeof e.pattern !== 'string' || typeof e.input !== 'string') {
    throw new ImportValidationError('pattern 与 input 必须是字符串');
  }
  if (e.engine !== 'backtrack' && e.engine !== 'nfa') {
    throw new ImportValidationError('engine 只能是 backtrack 或 nfa');
  }
  const budget: MatchBudget =
    e.budget && Number.isFinite(e.budget.maxEvents) && Number.isFinite(e.budget.maxExpansions)
      ? { maxEvents: Math.max(1, e.budget.maxEvents), maxExpansions: Math.max(1, e.budget.maxExpansions) }
      : { ...DEFAULT_BUDGET };
  const now = Date.now();
  return {
    id: newId(),
    name: typeof e.name === 'string' && e.name.trim() ? e.name : '导入的实验',
    pattern: e.pattern,
    input: e.input,
    engine: e.engine,
    budget,
    createdAt: now,
    updatedAt: now,
  };
}

export function downloadJson(file: ExportFile): void {
  downloadJsonData(file, file.experiment.name || 'regex-experiment');
}

function downloadJsonData(data: unknown, baseName: string, suffix = 'regex-lab.json'): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${baseName || 'regex-experiment'}.${suffix}`;
  a.click();
  URL.revokeObjectURL(url);
}

// ---- 等价比较材料导出 ----
// 导出必须含“实际反例”或“完整可达覆盖”的可复算表示：
// 字符类划分（含端点与代表码点）、两端原文、字符类覆盖、全部可达产品状态的
// 左右子集与迁移，或反例的逐码点两侧轨迹。不含无法复算的布尔空话。

export interface CompareExportFile {
  format: 'regex-lab-comparison';
  version: 1;
  exportedAt: string;
  status: CompareResult['status'];
  leftSource: string;
  rightSource: string;
  /** 字符类划分：每个类的端点、代表码点、两侧是否接受代表字符。 */
  charClasses: {
    index: number;
    lo: string;
    hi: string;
    sample: string;
    label: string;
    listed: boolean;
    leftAccepts: boolean;
    rightAccepts: boolean;
  }[];
  /** 反例（若不等价）：真实码点串 + 逐码点两侧轨迹。 */
  counterexample: {
    codePoints: string[];
    text: string;
    display: string;
    leftAccepts: boolean;
    rightAccepts: boolean;
    classIndices: number[];
    steps: {
      index: number;
      cp: string;
      label: string;
      classIndex: number;
      left: { before: number[]; after: number[]; matched: string[]; dead: boolean; acceptsHere: boolean };
      right: { before: number[]; after: number[]; matched: string[]; dead: boolean; acceptsHere: boolean };
    }[];
    leftNote: string;
    rightNote: string;
  } | null;
  /** 完整可达覆盖（仅等价时）：每个产品状态左右子集与字符类迁移。 */
  reachable: {
    id: number;
    leftSubset: number[];
    rightSubset: number[];
    leftAccepting: boolean;
    rightAccepting: boolean;
    transitions: { classIndex: number; to: number }[];
  }[];
  incompleteNote?: string;
  checkedPairs: number;
  stats: CompareResult['stats'];
  /** 左稿自身字符类划分的累计缓存（固定左稿时）。 */
  leftCache: { subsets: number; transitions: number };
}

function cpHex(cp: number): string {
  return 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
}

export function buildCompareExport(result: CompareResult, name: string): CompareExportFile {
  const ce = result.counterexample;
  return {
    format: 'regex-lab-comparison',
    version: 1,
    exportedAt: new Date().toISOString(),
    status: result.status,
    leftSource: result.leftSource,
    rightSource: result.rightSource,
    charClasses: result.classes.map((c) => ({
      index: c.index,
      lo: cpHex(c.lo),
      hi: cpHex(c.hi),
      sample: cpHex(c.sample),
      label: c.label,
      listed: c.listed,
      leftAccepts: c.leftAccepts,
      rightAccepts: c.rightAccepts,
    })),
    counterexample: ce
      ? {
          codePoints: ce.codePoints.map(cpHex),
          text: ce.text,
          display: ce.display,
          leftAccepts: ce.leftAccepts,
          rightAccepts: ce.rightAccepts,
          classIndices: ce.classIndices,
          steps: ce.steps.map((s) => ({
            index: s.index,
            cp: cpHex(s.cp),
            label: s.label,
            classIndex: s.classIndex,
            left: s.left,
            right: s.right,
          })),
          leftNote: ce.leftNote,
          rightNote: ce.rightNote,
        }
      : null,
    reachable: result.reachable,
    incompleteNote: result.incompleteNote,
    checkedPairs: result.checkedPairs,
    stats: result.stats,
    leftCache: {
      subsets: result.stats.leftCacheSubsetsTotal,
      transitions: result.stats.leftCacheTransitionsTotal,
    },
    name,
  } as CompareExportFile;
}

export function downloadCompareExport(result: CompareResult, name: string, compareBudget: CompareBudget): void {
  void compareBudget;
  const file = buildCompareExport(result, name);
  // 校验：等价必须有完整可达覆盖，不等价必须有实际反例，未完成必须写明原因。
  if (file.status === 'equivalent' && file.reachable.length === 0) {
    throw new Error('导出校验失败：等价结论缺少完整可达覆盖');
  }
  if (file.status === 'different' && file.counterexample === null) {
    throw new Error('导出校验失败：不等价结论缺少实际反例');
  }
  if (file.status === 'incomplete' && !file.incompleteNote) {
    throw new Error('导出校验失败：未完成结论缺少原因');
  }
  downloadJsonData(file, name || 'regex-comparison', 'regex-compare.json');
}
