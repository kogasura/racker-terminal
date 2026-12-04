import { invoke } from '@tauri-apps/api/core';

/**
 * タブの画面内容を保存・復元する。
 *
 * PTY のスクロールバックはプロセスと一蓮托生で、アプリを再起動すると失われる。
 * 「タブは戻るが中身は空」を避けるため、xterm でシリアライズした画面内容を
 * ファイルへ保存しておき、復元時に書き戻す。
 *
 * 保存先が localStorage ではなくファイルなのは、localStorage の容量制限
 * (5〜10MB) を超えるとタブ構成やお気に入りの永続化まで巻き添えで失敗するため。
 */

/**
 * 保存する scrollback の行数。
 *
 * 目的は「直前の作業が見えること」であり、履歴全部を残す必要はない。
 * 行数を絞ることで保存サイズとシリアライズのコストを抑える。
 */
export const SAVE_SCROLLBACK_LINES = 1000;

/**
 * 復元した内容と、これから始まる新しいセッションの境目に挟む区切り。
 *
 * 区切りが無いと、復元された過去の出力を「いま動いているプロセスの出力」だと
 * 誤解してしまう。灰色 (90) で目立たせすぎず、しかし明確に区切る。
 */
export const RESTORE_BANNER =
  '\r\n\x1b[90m──────── ここまでが前回の内容（プロセスは終了しています） ────────\x1b[0m\r\n\r\n';

/** SerializeAddon が代替画面の内容の前に置く切り替え（代替画面へ入り、左上へ移る）。 */
const ENTER_ALT_SCREEN = '\x1b[?1049h\x1b[H';

/**
 * 端末モードの設定・解除（DEC private mode の `CSI ? n h/l` と、挿入モードの `CSI 4 h`）。
 * SerializeAddon が画面の内容として出すのは文字・色・カーソル移動だけなので、
 * これに当たるのは末尾に付くモードの記録と、代替画面の切り替えに限られる。
 */
const TERMINAL_MODE = /\x1b\[(?:\?\d+[hl]|4h)/g;

/**
 * 保存した画面内容を、復元用に書き戻せる形へ直す。
 *
 * SerializeAddon は画面の内容に加えて、保存した瞬間の端末モード
 * （代替画面・マウス追跡・ブラケットペーストなど）まで書き出す。これをそのまま
 * 書き戻すと、モードを解除するはずのプロセスはもう居ないのに、新しいプロセスが
 * そのモードの中で動き始める。たとえば全画面表示の claude を保存したタブで
 * 再開に失敗してシェルが立ち上がると、代替画面（スクロールバックが無い）と
 * マウス追跡（ホイールがプロセスへ送られる）が残り、そのタブだけ縦スクロールが効かなくなる。
 * 保存のたびにその状態がまた記録されるので、一度こうなると直らない。
 *
 * そこで、代替画面の内容は通常画面へ続けて書き、モードの記録は捨てる。
 * モードは新しいプロセスが必要なら自分で設定し直す。
 * 保存側ではなく復元側で直すのは、すでに保存済みのファイルも同じ経路で直すため。
 */
export function toRestorableScreen(saved: string): string {
  return saved.split(ENTER_ALT_SCREEN).join('\r\n').replace(TERMINAL_MODE, '');
}

/** タブの画面内容を保存する。失敗は無視する（付加機能のため）。 */
export async function saveScrollback(tabId: string, content: string): Promise<void> {
  if (content.length === 0) return;
  try {
    await invoke('save_scrollback', { tabId, content });
  } catch (e) {
    console.warn('[scrollback] save failed:', e);
  }
}

/** 保存された画面内容を読み出す。無ければ null。 */
export async function loadScrollback(tabId: string): Promise<string | null> {
  try {
    return await invoke<string | null>('load_scrollback', { tabId });
  } catch (e) {
    console.warn('[scrollback] load failed:', e);
    return null;
  }
}

/** タブを閉じたときに保存内容を捨てる。 */
export async function deleteScrollback(tabId: string): Promise<void> {
  try {
    await invoke('delete_scrollback', { tabId });
  } catch (e) {
    console.warn('[scrollback] delete failed:', e);
  }
}

/**
 * 現存しないタブの保存ファイルを掃除する。
 * クラッシュ等で削除できなかったぶんが残り続けるため、起動時に一度呼ぶ。
 */
export async function pruneScrollback(keepTabIds: string[]): Promise<void> {
  try {
    await invoke('prune_scrollback', { keepTabIds });
  } catch (e) {
    console.warn('[scrollback] prune failed:', e);
  }
}
