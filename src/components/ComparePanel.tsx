// 双表达式等价比较面板：
// 同一份受限无捕获语法下，判断两份表达式对任意 Unicode 标量串的整串接受性是否一致。
// 比较由引擎的惰性成对子集构造完成；本面板负责
//   - 双编辑器与“编辑即废裁决”；
//   - 字符类划分（端点、代理区之外、未列字符）；
//   - 反例的逐码点两侧轨迹；
//   - 固定左稿的会话缓存指标（新增建表 vs 复用）；
//   - 反例送进基础实验、比较材料导出。

import { useCallback, useEffect, useRef, useState } from 'react';
import { compile } from '../engine/index';
import {
  compareAutomata,
  LeftDfaCache,
  type CompareBudget,
  type CompareResult,
} from '../engine/equivalence';
import { PatternEditor } from './PatternEditor';
import { downloadCompareExport } from '../persistence';
import { hexLabel } from '../engine/alphabet';

interface HistoryEntry {
  no: number;
  leftSource: string;
  rightSource: string;
  result: CompareResult;
}

interface Props {
  /** 点击反例时把反例原文送入基础实验输入（不改本比较）。 */
  onUseAsInput: (text: string) => void;
  /** 会话状态保存在 App 中，切换标签不丢裁决。 */
  session: CompareSession;
  onSessionChange: (next: CompareSession) => void;
}

export interface CompareSession {
  left: string;
  right: string;
  budget: CompareBudget;
  result: CompareResult | null;
  dirty: boolean;
  history: HistoryEntry[];
  /** 下一次比较的编号；放在会话里，切换标签重挂载不会重号。 */
  nextNo: number;
}

// 会话级左稿缓存跨标签切换保留：同一左稿源码复用已算表。
const leftCacheBySource = new Map<string, LeftDfaCache>();
const LEFT_CACHE_LIMIT = 4;
function getLeftCache(source: string, build: () => LeftDfaCache): LeftDfaCache {
  const hit = leftCacheBySource.get(source);
  if (hit) {
    // 重新插入以维持 LRU 顺序。
    leftCacheBySource.delete(source);
    leftCacheBySource.set(source, hit);
    return hit;
  }
  const cache = build();
  leftCacheBySource.set(source, cache);
  while (leftCacheBySource.size > LEFT_CACHE_LIMIT) {
    const oldest = leftCacheBySource.keys().next().value as string;
    leftCacheBySource.delete(oldest);
  }
  return cache;
}

// 固定左稿连续比较的演示脚本：
// 先以左稿 (a|b)*a 对右稿 [ab]* 核对——空串已在起点区分，为得到该结论只生成起态、未算任何迁移；
// 再把左稿逐步后接 (a|b)，同样空串即反例；最后固定回 (a|b)*a 与不同改写比较，
// 展示本次实现真正新增的左稿建表工作（起点表在空串反例时未展开，绝不算作现成）。
export const DEMO_SCRIPT: { left: string; right: string; note: string }[] = [
  { left: '(a|b)*a', right: '[ab]*', note: '空串即反例：只生成 1 个起态产品，0 迁移' },
  { left: '(a|b)*a(a|b)', right: '[ab]*', note: '左稿后接 (a|b)，空串仍立即区分（另一份左稿，独立建表）' },
  { left: '(a|b)*a(a|b)(a|b)', right: '[ab]*', note: '继续加长左稿，空串仍是反例' },
  { left: '(a|b)*a', right: '[ab]*(a|b)', note: '固定回左稿(a|b)*a 换右稿：此时才真正新增左表（3 条）' },
  { left: '(a|b)*a', right: '(a|b)*a', note: '同一左稿再比较：新增 17 条、命中复用 3 条' },
  { left: '(a|b)*a', right: '[ab]*a', note: '同语言改写：左稿新增 0、复用 20 条' },
  { left: '(a|b)*a', right: '[ab]*b', note: '再次固定左稿：最短反例 a，左稿仍 0 新增' },
];

const PRESETS: { name: string; left: string; right: string; note: string }[] = [
  {
    name: '空串反例：左 (a|b)*a / 右 [ab]*',
    left: '(a|b)*a',
    right: '[ab]*',
    note: '空串已区分：右稿接受 ε，左稿要求结尾 a。',
  },
  {
    name: '固定左稿：右 [ab]*a',
    left: '(a|b)*a',
    right: '[ab]*a',
    note: '两份都是“以 a 结尾的非空串”，应判等价（查完全部可达配对）。',
  },
  {
    name: '固定左稿：右 (a|b)*a',
    left: '(a|b)*a',
    right: '(a|b)*a',
    note: '同一语言的展开写法，等价。',
  },
  { name: '(a|b)* 与 [ab]*', left: '(a|b)*', right: '[ab]*', note: '经典等价改写。' },
  { name: '[ab]* 与 a* 最短反例 b', left: '[ab]*', right: 'a*', note: '最短区分串为 b（长度 1、码点最小）。' },
  { name: '点号与 [a] 未列字符', left: '.', right: '[a]', note: '差异落在用户例句从未出现的字符（U+0000）。' },
];

export function ComparePanel({ onUseAsInput, session, onSessionChange }: Props) {
  const [toast, setToast] = useState<string | null>(null);
  const left = session.left;
  const right = session.right;
  const budget = session.budget;
  const result = session.result;
  const dirty = session.dirty;
  const history = session.history;

  // 固定左稿的会话缓存：左稿不变时跨多次比较复用。
  const cacheRef = useRef<{ source: string; cache: LeftDfaCache } | null>(null);
  const didInit = useRef(false);

  const patch = (p: Partial<CompareSession>) => onSessionChange({ ...session, ...p });

  // 只做纯计算，不写会话状态；批量比较时可先算完再一次性提交。
  const computeOne = useCallback(
    (leftSrc: string, rightSrc: string): CompareResult | null => {
      const lc = compile(leftSrc);
      const rc = compile(rightSrc);
      if (!lc.ok || !lc.compiled || !rc.ok || !rc.compiled) return null;
      const lNfa = lc.compiled.nfa;
      const rNfa = rc.compiled.nfa;
      const cache = getLeftCache(leftSrc, () => new LeftDfaCache(leftSrc, lNfa));
      cacheRef.current = { source: leftSrc, cache };
      return compareAutomata(
        { source: leftSrc, nfa: lNfa },
        { source: rightSrc, nfa: rNfa },
        { budget, leftCache: cache },
      );
    },
    [budget],
  );

  const commit = useCallback(
    (steps: { left: string; right: string }[], results: (CompareResult | null)[]) => {
      const entries: HistoryEntry[] = [];
      let nextNo = session.nextNo;
      for (const step of steps) {
        const r = results[entries.length];
        if (!r) continue;
        entries.push({
          no: nextNo,
          leftSource: step.left,
          rightSource: step.right,
          result: r,
        });
        nextNo += 1;
      }
      const last = entries.length > 0 ? entries[entries.length - 1] : null;
      const newHistory = [...entries.reverse(), ...session.history].slice(0, 10);
      onSessionChange({
        ...session,
        left: last?.leftSource ?? session.left,
        right: last?.rightSource ?? session.right,
        result: last?.result ?? null,
        dirty: last === null ? session.dirty : false,
        history: newHistory,
        nextNo,
      });
      return last?.result ?? null;
    },
    [onSessionChange, session],
  );

  const runCompare = useCallback(
    (leftSrc: string, rightSrc: string) => {
      const r = computeOne(leftSrc, rightSrc);
      commit([{ left: leftSrc, right: rightSrc }], [r]);
      return r;
    },
    [computeOne, commit],
  );

  // 仅当会话尚未有任何裁决/编辑时自动跑一次默认演示；
  // 切换标签重新挂载不会覆盖已有比较结果。
  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    if (session.result === null && !session.dirty && session.history.length === 0) {
      runCompare(session.left, session.right);
    }
  }, [runCompare, session]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const editLeft = (v: string) => {
    patch({ left: v, result: null, dirty: true, history: [], nextNo: 1 });
  };
  const editRight = (v: string) => {
    patch({ right: v, result: null, dirty: true, history: [], nextNo: 1 });
  };

  const leftCompiled = compile(left);
  const rightCompiled = compile(right);

  const statusBadge = () => {
    if (dirty) {
      return <div className="verdict-badge idle">已编辑：旧裁决立即失效，请重新比较</div>;
    }
    if (!result) {
      return <div className="verdict-badge idle">尚未比较</div>;
    }
    if (result.status === 'equivalent') {
      return (
        <div className="verdict-badge match">
          等价：全部 {result.reachable.length} 个可达产品状态均已查完，两侧接受性处处一致
        </div>
      );
    }
    if (result.status === 'different') {
      return (
        <div className="verdict-badge reject">
          不等价：已找到最短（{result.counterexample?.codePoints.length ?? 0} 个码点）且同长码点序最小的区分串
        </div>
      );
    }
    return (
      <div className="verdict-badge budget">
        未完成：预算先尽，仅保留已检查范围，不能据此称等价
      </div>
    );
  };

  const activeResult = dirty ? null : result;

  return (
    <div className="compare-panel">
      <p className="hint-text">
        在基础无捕获语法下比较两份表达式的<b>整串接受性</b>，不依赖捕获或替换。实现采用<b>惰性成对子集构造</b>：
        从成对起态按需生成字符类迁移；固定左稿时保留其已算表，右稿改写只重做配对。
        另一方案是先把两份完整的可达确定自动机建好再比较——首次使用付出更大的建表等待与空间，
        之后固定稿的转移可直接查表；本实验台选择惰性方案，以便早遇差异即停、不展开无关子集。
        只有全部可达产品状态查完才称等价；预算先尽则标注未完成。
      </p>

      <div className="compare-editors">
        <div>
          <h3>左稿（教师原稿）</h3>
          <PatternEditor
            value={left}
            onChange={editLeft}
            error={leftCompiled.ok ? null : leftCompiled.error ?? null}
            activeSpan={null}
          />
        </div>
        <div>
          <h3>右稿（学生改写）</h3>
          <PatternEditor
            value={right}
            onChange={editRight}
            error={rightCompiled.ok ? null : rightCompiled.error ?? null}
            activeSpan={null}
          />
        </div>
      </div>

      <div className="preset-row">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            className="chip"
            title={p.note}
            onClick={() => {
              runCompare(p.left, p.right);
              setToast(p.note);
            }}
          >
            {p.name}
          </button>
        ))}
      </div>

      <div className="settings-row compare-settings">
        <button
          onClick={() => {
            // 顺序执行脚本并一次性提交历史；左稿缓存保存在会话级映射中，
            // 因而能看到“空串反例未建表 → 固定左稿后才新增左表”的真实差异。
            const results: (CompareResult | null)[] = [];
            for (const step of DEMO_SCRIPT) {
              results.push(computeOne(step.left, step.right));
            }
            const last = commit(
              DEMO_SCRIPT.map((s) => ({ left: s.left, right: s.right })),
              results,
            );
            setToast(
              last
                ? '演示完成：查看下方历史表——空串反例只有起态、0 迁移；固定左稿再次比较才出现新增左表与复用'
                : '演示中断：脚本中某步表达式有语法错误',
            );
          }}
        >
          演示：空串反例 → 固定左稿增量建表
        </button>
        <label>
          产品状态预算
          <input
            type="number"
            min={1}
            value={budget.maxPairs}
            onChange={(e) => patch({ budget: { ...budget, maxPairs: Math.max(1, Number(e.target.value) || 1) } })}
          />
        </label>
        <label>
          迁移预算
          <input
            type="number"
            min={1}
            value={budget.maxTransitions}
            onChange={(e) => patch({ budget: { ...budget, maxTransitions: Math.max(1, Number(e.target.value) || 1) } })}
          />
        </label>
        <button className="primary" disabled={!leftCompiled.ok || !rightCompiled.ok} onClick={() => runCompare(left, right)}>
          开始比较
        </button>
        <button
          disabled={!activeResult}
          onClick={() => {
            if (!activeResult) return;
            try {
              downloadCompareExport(activeResult, '等价比较', budget);
              setToast('已导出：含字符类划分与' + (activeResult.status === 'equivalent' ? '完整可达覆盖' : activeResult.status === 'different' ? '实际反例' : '未完成范围'));
            } catch (e) {
              setToast(String(e));
            }
          }}
        >
          导出比较材料
        </button>
      </div>

      {(leftCompiled.ok === false || rightCompiled.ok === false) && (
        <p className="error-text">任一侧存在语法错误，无法比较；修正后旧裁决同样作废。</p>
      )}

      {statusBadge()}

      {activeResult && (
        <>
          {/* 结果引用两份源码 */}
          <div className="compare-sources">
            <div>
              <span className="hint-text">左稿源码</span>
              <code>{leftDisplay(activeResult.leftSource)}</code>
            </div>
            <div>
              <span className="hint-text">右稿源码</span>
              <code>{leftDisplay(activeResult.rightSource)}</code>
            </div>
          </div>

          <Metrics result={activeResult} />

          {activeResult.incompleteNote && (
            <p className="warn-text">⚠ {activeResult.incompleteNote}（已检查 {activeResult.checkedPairs} 个产品状态）</p>
          )}
        </>
      )}

      {activeResult?.counterexample && (
        <CounterexampleView
          ce={activeResult.counterexample}
          pairStates={activeResult.stats.pairStates}
          transitions={activeResult.stats.transitionsComputed}
          onUseAsInput={(text) => {
            onUseAsInput(text);
            setToast('已把反例送入基础实验输入；本比较保持不变');
          }}
        />
      )}

      {activeResult && activeResult.classes.length > 0 && (
        <ClassTable result={activeResult} />
      )}

      {activeResult?.status === 'equivalent' && activeResult.reachable.length > 0 && (
        <div className="explain-box">
          <h3>完整可达覆盖（{activeResult.reachable.length} 个产品状态）</h3>
          <p className="hint-text">
            下表的左右子集与字符类迁移是完整可达确定自动机的可复算表示；全部状态两侧接受性一致，
            才宣告等价。导出材料会携带这份覆盖。
          </p>
          <div className="reachable-scroll">
            <table className="bench-table">
              <thead>
                <tr>
                  <th>产品状态</th>
                  <th>左子集</th>
                  <th>右子集</th>
                  <th>接受性</th>
                  <th>字符类迁移（类→状态）</th>
                </tr>
              </thead>
              <tbody>
                {activeResult.reachable.map((p) => (
                  <tr key={p.id}>
                    <td className="num">#{p.id}</td>
                    <td className="mono">{fmtSet(p.leftSubset)}</td>
                    <td className="mono">{fmtSet(p.rightSubset)}</td>
                    <td>{p.leftAccepting ? '接受' : '拒绝'}</td>
                    <td className="mono">
                      {p.transitions.map((t) => `#${t.classIndex}→#${t.to}`).join('、')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {history.length > 0 && (
        <div className="explain-box">
          <h3>比较历史（固定左稿可继续比较，观察新增建表工作）</h3>
          <p className="hint-text">
            “左稿新增/复用”只统计真正新算与命中的左稿迁移；后台未算的表不会被记作现成。
            累计列为会话内左稿表规模。
          </p>
          <table className="bench-table">
            <thead>
              <tr>
                <th>#</th>
                <th>左稿</th>
                <th>右稿</th>
                <th>结论</th>
                <th>产品状态</th>
                <th>左稿新增 / 复用</th>
                <th>左稿累计表</th>
                <th>总迁移</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.no}>
                  <td className="num">{h.no}</td>
                  <td className="mono">{leftDisplay(h.leftSource)}</td>
                  <td className="mono">{leftDisplay(h.rightSource)}</td>
                  <td>{statusText(h.result)}</td>
                  <td className="num">{h.result.stats.pairStates}</td>
                  <td className="num">
                    {h.result.stats.leftTransitionsComputed} / {h.result.stats.leftTransitionsReused}
                  </td>
                  <td className="num">
                    {h.result.stats.leftCacheSubsetsTotal} 子集 / {h.result.stats.leftCacheTransitionsTotal} 迁移
                  </td>
                  <td className="num">{h.result.stats.transitionsComputed}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="hint-text">
            {history.some((h) => h.result.stats.leftTransitionsReused > 0)
              ? '已出现左稿表复用：后续比较只对尚未到过的左子集新增建表。'
              : '尚未出现复用；继续把右稿改成与同一左稿的另一改写，即会命中已算的左转移。'}
          </p>
        </div>
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function statusText(r: CompareResult): string {
  if (r.status === 'equivalent') return '等价（已查完）';
  if (r.status === 'different') return `不等价：${r.counterexample?.display ?? ''}`;
  return '未完成（预算先尽）';
}

function leftDisplay(src: string): string {
  return src === '' ? 'ε（空串）' : src;
}

function fmtSet(s: number[]): string {
  return s.length === 0 ? '∅' : s.map((x) => '#' + x).join(',');
}

function Metrics({ result }: { result: CompareResult }) {
  const s = result.stats;
  return (
    <div className="metrics compare-metrics">
      <div><span>产品状态(本次)</span><b>{s.pairStates}</b></div>
      <div><span>总迁移(本次)</span><b>{s.transitionsComputed}</b></div>
      <div><span>左稿新增迁移</span><b>{s.leftTransitionsComputed}</b></div>
      <div><span>左稿复用迁移</span><b>{s.leftTransitionsReused}</b></div>
      <div><span>右稿迁移</span><b>{s.rightTransitionsComputed}</b></div>
      <div><span>检查深度</span><b>{s.maxDepth}</b></div>
    </div>
  );
}

function CounterexampleView({
  ce,
  pairStates,
  transitions,
  onUseAsInput,
}: {
  ce: NonNullable<CompareResult['counterexample']>;
  pairStates: number;
  transitions: number;
  onUseAsInput: (text: string) => void;
}) {
  return (
    <div className="explain-box counterexample">
      <h3>区分串（最短优先，再按码点序最小）</h3>
      <div className="ce-headline">
        <code className="ce-text">{ce.display}</code>
        <button className="primary" onClick={() => onUseAsInput(ce.text)}>
          作为基础实验的新输入
        </button>
      </div>
      <p className="hint-text">
        左稿：<b className={ce.leftAccepts ? 'ce-ok' : 'ce-bad'}>{ce.leftAccepts ? '接受' : '拒绝'}</b>（{ce.leftNote}）；
        右稿：<b className={ce.rightAccepts ? 'ce-ok' : 'ce-bad'}>{ce.rightAccepts ? '接受' : '拒绝'}</b>（{ce.rightNote}）。
      </p>
      <p className="hint-text">
        为得到该结论，本次实际生成 <b>{pairStates}</b> 个产品状态、<b>{transitions}</b> 条迁移。
        {ce.codePoints.length === 0 && ' 空串在最浅的起态就已区分，因而未展开任何字符类迁移。'}
      </p>

      <p className="hint-text">
        码点串：{ce.codePoints.length === 0 ? '（空串）' : ce.codePoints.map(hexLabel).join(' ')}；
        对应字符类：{ce.classIndices.length === 0 ? '（起态）' : ce.classIndices.map((i) => '#' + i).join('、')}。
      </p>

      {ce.steps.length === 0 ? (
        <p className="hint-text">空串无需消费任何码点：两侧在起态的接受性已不同，因此没有展开任何迁移。</p>
      ) : (
        <div className="reachable-scroll">
          <table className="bench-table">
            <thead>
              <tr>
                <th>#</th>
                <th>码点</th>
                <th>类</th>
                <th>左稿消费后活跃集合</th>
                <th>左稿判定</th>
                <th>右稿消费后活跃集合</th>
                <th>右稿判定</th>
              </tr>
            </thead>
            <tbody>
              {ce.steps.map((st) => (
                <tr key={st.index}>
                  <td className="num">{st.index}</td>
                  <td className="mono">{st.label}</td>
                  <td className="num">#{st.classIndex}</td>
                  <td className="mono">{fmtSet(st.left.after)}</td>
                  <td>{sideVerdict(st.left)}</td>
                  <td className="mono">{fmtSet(st.right.after)}</td>
                  <td>{sideVerdict(st.right)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint-text">
        每步先求 ε 闭包，再按字符类代表码点消费；活跃集合清空即该侧提前失败，
        输入耗尽仍无接受态则是“接受态不在集合”的失败。
      </p>
    </div>
  );
}

function sideVerdict(step: { dead: boolean; acceptsHere: boolean; matched: string[] }): string {
  if (step.dead) return '活跃集清空';
  if (step.acceptsHere) return '已接受该前缀';
  return step.matched.length > 0 ? '继续（消费 ' + step.matched.join('/') + '）' : '继续';
}

function ClassTable({ result }: { result: CompareResult }) {
  return (
    <div className="explain-box">
      <h3>字符类划分（{result.classes.length} 类，覆盖全部 Unicode 标量；代理项不在字母表）</h3>
      <p className="hint-text">
        合并两份表达式的字面量、集合端点与点号覆盖；代表码点取类内最小标量。
        点号写作 U+0000..U+D7FF ∪ U+E000..U+10FFFF，因此代理项区间不产生类；
        未在任一侧字面量出现的字符仍保留为独立类，比较不依赖用户例句里的字符。
      </p>
      <div className="reachable-scroll">
        <table className="bench-table">
          <thead>
            <tr>
              <th>类</th>
              <th>码点区间</th>
              <th>代表码点</th>
              <th>左稿接受代表</th>
              <th>右稿接受代表</th>
              <th>是否未列字符</th>
            </tr>
          </thead>
          <tbody>
            {result.classes.map((c) => (
              <tr key={c.index}>
                <td className="num">#{c.index}</td>
                <td className="mono">{hexLabel(c.lo)}..{hexLabel(c.hi)}</td>
                <td className="mono">{hexLabel(c.sample)}</td>
                <td>{c.leftAccepts ? '是' : '否'}</td>
                <td>{c.rightAccepts ? '是' : '否'}</td>
                <td>{c.listed ? '—' : '是（保留）'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
