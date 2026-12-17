import { describe, it, expect, vi, beforeEach } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { readClipboardInput } from './clipboardPaste';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const invokeMock = vi.mocked(invoke);
const SAVED = 'C:\\Users\\me\\AppData\\Local\\app\\pasted-images\\paste-1.png';

/** クリップボードの中身を差し替える。items は MIME タイプ → バイト列。 */
function setClipboard(text: string, items: Record<string, number[]>[] = []) {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: vi.fn().mockResolvedValue(text),
      read: vi.fn().mockResolvedValue(
        items.map((data) => ({
          types: Object.keys(data),
          getType: async (type: string) => ({
            arrayBuffer: async () => new Uint8Array(data[type]).buffer,
          }),
        })),
      ),
    },
  });
}

describe('readClipboardInput', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(SAVED);
  });

  it('画像だけなら保存して、そのパスを返す', async () => {
    setClipboard('', [{ 'image/png': [1, 2, 3] }]);
    expect(await readClipboardInput(false)).toBe(SAVED);
    expect(invokeMock).toHaveBeenCalledWith('save_pasted_image', new Uint8Array([1, 2, 3]));
  });

  it('WSL タブでは /mnt/c/... のパスを返す', async () => {
    setClipboard('', [{ 'image/png': [1] }]);
    expect(await readClipboardInput(true)).toBe(
      '/mnt/c/Users/me/AppData/Local/app/pasted-images/paste-1.png',
    );
  });

  it('テキストもあればテキストを優先し、画像は保存しない', async () => {
    setClipboard('cell', [{ 'text/plain': [0], 'image/png': [1] }]);
    expect(await readClipboardInput(false)).toBe('cell');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('テキストも画像も無ければ空文字列を返す', async () => {
    setClipboard('', [{ 'text/html': [0] }]);
    expect(await readClipboardInput(false)).toBe('');
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
