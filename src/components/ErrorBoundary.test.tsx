import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

/** 描画時に必ず投げるコンポーネント。 */
function Boom(): never {
  throw new Error('描画に失敗するテスト用の例外');
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    // React が投げるエラーを console に出すのでテスト出力を汚さないよう抑制する
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('例外が無ければ子をそのまま描画する', () => {
    const { container } = render(
      <ErrorBoundary>
        <div>正常な中身</div>
      </ErrorBoundary>,
    );
    expect(container.textContent).toContain('正常な中身');
  });

  // 無限再レンダー（更新深度超過, #73）も React からは普通の例外として届くので、ここと同じ道筋で受け止める。
  it('描画時の例外を受け止め、メッセージ・スタック・コンポーネント・操作ボタンを出す（白画面にしない）', () => {
    const { container } = render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );
    expect(container.textContent).toContain('アプリの描画に失敗しました');
    expect(container.textContent).toContain('描画に失敗するテスト用の例外');
    expect(container.textContent).toContain('スタック');
    expect(container.textContent).toContain('コンポーネント');
    // Boom がスタックに現れること（どこで落ちたか分かること）
    expect(container.textContent).toContain('Boom');
    const labels = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toContain('コピー');
    expect(labels).toContain('再読み込み');
  });
});
