import { invoke } from '@tauri-apps/api/core';
import { formatDroppedPaths } from './dragDropPath';

/** クリップボードの画像を PNG で取り出す。画像が無ければ null。 */
async function readClipboardPng(): Promise<Blob | null> {
  // スクリーンショットの元の形式 (DIB 等) によらず、WebView が image/png に揃えて返す。
  const items = await navigator.clipboard.read();
  const item = items.find((i) => i.types.includes('image/png'));
  return item ? item.getType('image/png') : null;
}

/**
 * 貼り付けでターミナルへ入力する文字列を、クリップボードから作る。
 *
 * - テキストがあればそのまま返す。Excel のセルのようにテキストと画像の両方を持つものは、
 *   ターミナルで欲しいのは文字なので、画像は見ない。
 * - 画像だけ (スクリーンショット等) なら、ファイルに保存してそのパスを返す。
 *   パスの書き方はファイルをドロップしたときと同じ (WSL タブでは `/mnt/c/...`)。
 * - どちらも無ければ空文字列。
 */
export async function readClipboardInput(isWsl: boolean): Promise<string> {
  const text = await navigator.clipboard.readText();
  if (text) return text;

  const png = await readClipboardPng();
  if (!png) return '';
  const path = await invoke<string>('save_pasted_image', new Uint8Array(await png.arrayBuffer()));
  return formatDroppedPaths([path], isWsl);
}
