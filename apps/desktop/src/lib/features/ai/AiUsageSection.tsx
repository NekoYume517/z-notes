import { useEffect, useState } from 'react';
import type { AiUsageSummaryDto } from '../../ipc/bindings';
import { aiApi, describeAiError, type AiApi } from './aiApi';
import {
  dailyBars,
  formatCompactTokens,
  formatTokens,
  hasUsage,
  maxDailyTotal,
  modelShareRows,
  providerLabel,
} from './usageModel';
import './AiSettings.css';

export interface AiUsageSectionProps {
  api?: AiApi;
  initialDays?: 7 | 30;
}

const numberOrZero = (value: number | null | undefined): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** Settings "用量" page: request/token cards, daily bar chart and per-model table. */
export default function AiUsageSection({ api = aiApi, initialDays = 7 }: AiUsageSectionProps) {
  const [days, setDays] = useState<7 | 30>(initialDays);
  const [summary, setSummary] = useState<AiUsageSummaryDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void api
      .usageSummary(days)
      .then((value) => {
        if (!active) return;
        setSummary(value);
        setLoading(false);
      })
      .catch((reason) => {
        if (!active) return;
        setError(describeAiError(reason));
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, days, reloadKey]);

  const totals = summary?.totals;
  const bars = summary ? dailyBars(summary) : [];
  const rows = summary ? modelShareRows(summary) : [];
  const peak = summary ? maxDailyTotal(summary) : 0;
  const labelStep = bars.length > 14 ? Math.ceil(bars.length / 10) : 1;

  return (
    <section className="ai-usage-section" aria-label="AI 用量" data-testid="ai-usage">
      <div className="ai-usage-head">
        <h2>AI 用量</h2>
        <div className="ai-usage-range" role="group" aria-label="统计范围">
          <button type="button" aria-pressed={days === 7} onClick={() => setDays(7)}>近 7 天</button>
          <button type="button" aria-pressed={days === 30} onClick={() => setDays(30)}>近 30 天</button>
        </div>
      </div>
      <p className="ai-settings-hint">
        统计本机发出的 AI 请求与 token 消耗：每次模型调用各记一次（包含工具调用循环中的中间请求），数据只保存在本机笔记库中。
      </p>

      {error && (
        <div role="alert" className="ai-usage-error">
          {error}
          <button type="button" onClick={() => setReloadKey((value) => value + 1)}>重试</button>
        </div>
      )}
      {loading && !summary && !error && <p>正在读取用量…</p>}

      {summary && (
        <>
          <div className="ai-usage-cards">
            <div className="ai-usage-card" data-testid="usage-requests">
              <span>请求次数</span>
              <strong>{formatTokens(numberOrZero(totals?.requests))}</strong>
            </div>
            <div className="ai-usage-card" data-testid="usage-prompt">
              <span>输入 Token</span>
              <strong>{formatCompactTokens(numberOrZero(totals?.prompt_tokens))}</strong>
            </div>
            <div className="ai-usage-card" data-testid="usage-completion">
              <span>输出 Token</span>
              <strong>{formatCompactTokens(numberOrZero(totals?.completion_tokens))}</strong>
            </div>
            <div className="ai-usage-card" data-testid="usage-total">
              <span>总 Token</span>
              <strong>{formatCompactTokens(numberOrZero(totals?.total_tokens))}</strong>
            </div>
          </div>

          {hasUsage(summary) ? (
            <figure className="ai-usage-chart" aria-label="每日 token 用量柱状图">
              <figcaption>
                每日 Token 用量 · {summary.start_date} 至 {summary.end_date}
              </figcaption>
              <div
                className="ai-usage-bars"
                role="img"
                aria-label={`每日 token 用量柱状图，峰值 ${formatCompactTokens(peak)} tokens`}
              >
                {bars.map((bar, index) => (
                  <div
                    key={bar.date}
                    className="ai-usage-bar-col"
                    title={`${bar.date}：${formatCompactTokens(bar.totalTokens)} tokens · ${bar.requests} 次请求`}
                    data-date={bar.date}
                  >
                    <div className="ai-usage-bar-track">
                      <div
                        className={'ai-usage-bar' + (bar.totalTokens > 0 ? '' : ' empty')}
                        style={{ height: `${bar.height}px` }}
                      />
                    </div>
                    <span className="ai-usage-bar-label">
                      {index % labelStep === 0 ? bar.label : ''}
                    </span>
                  </div>
                ))}
              </div>
              <div className="ai-usage-axis">
                <span>峰值 {formatCompactTokens(peak)} tokens</span>
                <span>共 {bars.length} 天</span>
              </div>
            </figure>
          ) : (
            <p className="ai-usage-empty" data-testid="ai-usage-empty">
              最近 {days} 天还没有 AI 调用记录。在右侧打开「AI 助手」对话后，这里会显示用量统计。
            </p>
          )}

          {rows.length > 0 && (
            <div className="ai-usage-models">
              <h3>按模型统计</h3>
              <table>
                <thead>
                  <tr>
                    <th scope="col">模型</th>
                    <th scope="col">服务商</th>
                    <th scope="col">请求</th>
                    <th scope="col">输入</th>
                    <th scope="col">输出</th>
                    <th scope="col">总计</th>
                    <th scope="col">占比</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={`${row.provider}:${row.model}`} data-testid="usage-model-row">
                      <td className="ai-usage-model-name">{row.model}</td>
                      <td>{providerLabel(row.provider)}</td>
                      <td>{formatTokens(row.requests)}</td>
                      <td>{formatCompactTokens(row.promptTokens)}</td>
                      <td>{formatCompactTokens(row.completionTokens)}</td>
                      <td>{formatCompactTokens(row.totalTokens)}</td>
                      <td className="ai-usage-share">
                        <span className="ai-usage-share-track">
                          <span
                            className="ai-usage-share-fill"
                            style={{ width: `${Math.max(0, Math.min(100, row.percent))}%` }}
                          />
                        </span>
                        <span>{row.percent}%</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
