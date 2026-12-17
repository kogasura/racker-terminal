import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import { attachWheelScroll, mouseReportCount, notchLines } from './wheelScroll';

/** Windows の設定が systemLines 行のとき、下へ 1 ノッチ回すと届く値。 */
const notch = (systemLines: number) => ({
  deltaY: (systemLines * 100) / 3,
  deltaMode: WheelEvent.DOM_DELTA_PIXEL,
  wheelDeltaY: -120,
});

describe('notchLines', () => {
  it('Windows の「一度にスクロールする行数」を返す（上向きは負）', () => {
    expect(notchLines(notch(3), 40)).toBe(3);
    expect(notchLines(notch(8), 40)).toBe(8);
    expect(notchLines({ ...notch(8), deltaY: -800 / 3, wheelDeltaY: 120 }, 40)).toBe(-8);
  });

  it('設定が「1 画面ずつ」なら画面の行数を返す', () => {
    const page = { deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_PAGE, wheelDeltaY: -120 };
    expect(notchLines(page, 40)).toBe(40);
  });

  it('トラックパッドの細かい動きは扱わない', () => {
    const pixel = { deltaMode: WheelEvent.DOM_DELTA_PIXEL };
    expect(notchLines({ ...pixel, deltaY: 8, wheelDeltaY: -24 }, 40)).toBeNull();
    expect(notchLines({ ...pixel, deltaY: 8, wheelDeltaY: -120 }, 40)).toBeNull();
    expect(notchLines({ ...pixel, deltaY: 0, wheelDeltaY: 0 }, 40)).toBeNull();
  });
});

describe('mouseReportCount', () => {
  it('claude が「最初の信号で 3 行、続きは 1 行ずつ」動かす前提で数える', () => {
    expect([1, 3, 5, -8].map(mouseReportCount)).toEqual([1, 1, 3, 6]);
  });
});

describe('attachWheelScroll', () => {
  const abort = new AbortController();
  afterEach(() => {
    document.body.replaceChildren();
  });

  /** xterm 役の内側の要素に、届いたホイールイベントを記録する。 */
  function setup(mouseTrackingMode: string, type: 'normal' | 'alternate') {
    const host = document.createElement('div');
    const inner = document.createElement('div');
    host.append(inner);
    document.body.append(host);
    const received: WheelEvent[] = [];
    inner.addEventListener('wheel', (e) => received.push(e));
    const scrollLines = vi.fn();
    const term = { rows: 40, modes: { mouseTrackingMode }, buffer: { active: { type } }, scrollLines };
    attachWheelScroll(host, term as unknown as Terminal, abort.signal);

    const wheel = (modifier: { ctrlKey?: boolean } = {}) => {
      const { wheelDeltaY, ...base } = notch(8);
      const ev = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...base });
      // テスト環境の WheelEvent は、この 2 つを init から受け取らない
      Object.defineProperty(ev, 'wheelDeltaY', { value: wheelDeltaY });
      Object.defineProperty(ev, 'ctrlKey', { value: modifier.ctrlKey ?? false });
      inner.dispatchEvent(ev);
      return ev;
    };
    return { received, scrollLines, wheel };
  }

  it('マウス追跡中のアプリには、行数に応じた数の信号を送らせる', () => {
    const { received, scrollLines, wheel } = setup('any', 'alternate');
    const original = wheel();
    expect(received).toHaveLength(6);
    expect(received).not.toContain(original);
    expect(received[0]).toMatchObject({ deltaY: 1, deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(original.defaultPrevented).toBe(true);
    expect(scrollLines).not.toHaveBeenCalled();
  });

  it('マウスを追跡しない全画面アプリ（less など）には、行数ぶん送らせる', () => {
    const { received, wheel } = setup('none', 'alternate');
    wheel();
    expect(received).toHaveLength(8);
  });

  it('シェルの履歴は、行数ぶん直接動かす', () => {
    const { received, scrollLines, wheel } = setup('none', 'normal');
    wheel();
    expect(scrollLines).toHaveBeenCalledExactlyOnceWith(8);
    expect(received).toHaveLength(0);
  });

  it('修飾キー付きは xterm にそのまま渡す', () => {
    const { received, wheel } = setup('any', 'alternate');
    const original = wheel({ ctrlKey: true });
    expect(received).toEqual([original]);
    expect(original.defaultPrevented).toBe(false);
  });
});
