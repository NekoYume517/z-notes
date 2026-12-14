import { formatNumber, type WordCount as Count } from './word-count';
import './WordCount.css';

export default function WordCount({ count, ariaLabel = '字数统计' }: { count: Count; ariaLabel?: string }) {
  const detail = `中文 ${formatNumber(count.cjkCharacters)} 字 · 英文 ${formatNumber(count.latinWords)} 词`;
  return (
    <p className="word-count" aria-label={ariaLabel} title={detail}>
      <strong>{formatNumber(count.characters)}</strong> 字符 · <strong>{formatNumber(count.words)}</strong> 词
      {count.codeCharacters > 0 && <span>不含代码块 {formatNumber(count.codeCharacters)} 字符</span>}
    </p>
  );
}
