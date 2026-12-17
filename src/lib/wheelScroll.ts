import type { Terminal } from '@xterm/xterm';

/**
 * マウスのホイールで動く量を、Windows の「一度にスクロールする行数」に合わせる。
 *
 * xterm はこの設定を見ない。マウス追跡中のアプリ (全画面表示の claude・vim など) には
 * 1 ノッチにつき信号を 1 つしか送らず、シェルの履歴では固定の量だけ動かす。
 * そこで xterm より先にホイールイベントを受け取り、設定の行数ぶんの操作に直す。
 * 信号の中身 (座標やエンコーディング) は、ホイールイベントを作って xterm に組み立てさせる。
 *
 * トラックパッドは細かい動きがそのまま届くので、xterm に任せる。
 */

/** Windows の「一度にスクロールする行数」が 3 のとき、1 ノッチは 100px で届く。 */
const PIXELS_PER_LINE = 100 / 3;

/** ホイール 1 ノッチぶんの wheelDelta。 */
const NOTCH_WHEEL_DELTA = 120;

/** マウス追跡中のアプリが、単独の信号 1 つで動かす行数。claude (実測) も vim の既定も 3 行。 */
const LINES_PER_MOUSE_REPORT = 3;

/** ホイールイベントのうち、量の計算に使う部分。 */
export type WheelAmount = Pick<WheelEvent, 'deltaY' | 'deltaMode'> & {
  /** 標準外だが Chromium にはある。マウスのホイールなら 120 の倍数 */
  readonly wheelDeltaY?: number;
};

/** ノッチ式のホイールなら動かす行数 (下向きが正)、トラックパッドなどなら null。 */
export function notchLines(ev: WheelAmount, rows: number): number | null {
  if (!ev.wheelDeltaY || ev.wheelDeltaY % NOTCH_WHEEL_DELTA !== 0) return null;
  // Windows の設定が「1 画面ずつ」のとき
  if (ev.deltaMode === WheelEvent.DOM_DELTA_PAGE) return ev.deltaY * rows;
  // 1 行に満たない動きは、wheelDelta が 120 と申告されていてもノッチではない → 0 になる
  return Math.round(ev.deltaY / PIXELS_PER_LINE) || null;
}

/**
 * lines 行動かすために、マウス追跡中のアプリへ送る信号の数。
 *
 * claude は、まとめて届いた信号の 2 つ目以降を 1 行ずつと数える (2.1.348 で実測。
 * 3 信号で 5 行、6 信号で 8 行) ので、それに合わせる。信号ごとに 3 行動かすアプリ
 * (vim など) では、Windows の設定が 3 行より多いとき余分に動く。
 */
export function mouseReportCount(lines: number): number {
  return Math.max(1, Math.abs(lines) - (LINES_PER_MOUSE_REPORT - 1));
}

/** ホイールを受け取る処理をターミナルの親要素に付ける。signal で外す。 */
export function attachWheelScroll(host: HTMLElement, term: Terminal, signal: AbortSignal): void {
  /** 自分で作ったイベントを xterm に渡している間。 */
  let replaying = false;

  /** 信号 1 つぶんのホイールイベントを count 回、xterm に渡す。 */
  function replay(ev: WheelEvent, count: number): void {
    replaying = true;
    try {
      for (let i = 0; i < count; i++) {
        ev.target?.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            deltaY: Math.sign(ev.deltaY),
            clientX: ev.clientX,
            clientY: ev.clientY,
          }),
        );
      }
    } finally {
      replaying = false;
    }
  }

  function handleWheel(ev: WheelEvent): void {
    // 修飾キー付き (横スクロール・拡大など) は xterm とブラウザに任せる
    if (replaying || ev.shiftKey || ev.ctrlKey || ev.altKey) return;
    const lines = notchLines(ev, term.rows);
    if (lines === null) return;

    ev.preventDefault();
    ev.stopImmediatePropagation();
    if (term.modes.mouseTrackingMode !== 'none') {
      replay(ev, mouseReportCount(lines));
    } else if (term.buffer.active.type === 'alternate') {
      // less など。xterm がイベント 1 つを矢印キー 1 回 (1 行) に直す
      replay(ev, Math.abs(lines));
    } else {
      term.scrollLines(lines);
    }
  }

  // capture: xterm が内側の要素に付けたリスナーより先に受け取る
  host.addEventListener('wheel', handleWheel, { capture: true, passive: false, signal });
}
