import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMachine } from '../../architecture/machine';
import { useAppStore } from '../../store/appStore';
import { createEffectRunner } from './effects';
import { initialState, transition, type TabsEffect, type TabsState } from './machine';
import type { TabsEvent } from './events';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));

// 裁定を通ったコマンドが store に届くところまで。
// 旧 TerminalPane.keys.test.ts が store の結果まで見ていた分を、ここが引き受ける。

function boot() {
  return createMachine<TabsState, TabsEvent, TabsEffect>({
    initial: initialState,
    transition,
    run: createEffectRunner(),
  });
}

/**
 * store の action を一時的に差し替えて呼び出しを記録する。
 *
 * vi.spyOn は使わない: zustand の set は state オブジェクトを作り直すため、
 * spy を張った関数がそのまま次の state に引き継がれ、restoreAllMocks でも
 * 現在の state からは剥がれず、呼び出し回数がテスト間で漏れる。
 */
function stubAction(name: string) {
  const calls: unknown[][] = [];
  const store = useAppStore as unknown as {
    getState: () => Record<string, unknown>;
    setState: (p: Record<string, unknown>) => void;
  };
  const original = store.getState()[name];
  store.setState({ [name]: (...args: unknown[]) => calls.push(args) });
  return { calls, restore: () => store.setState({ [name]: original }) };
}

beforeEach(() => {
  useAppStore.setState({
    groups: [{ id: 'g1', title: 'Default', collapsed: false, tabIds: ['t1', 't2'] }],
    tabs: {
      t1: { id: 't1', groupId: 'g1', status: 'live' },
      t2: { id: 't2', groupId: 'g1', status: 'live' },
    },
    activeTabId: 't1',
    activeGroupId: 'g1',
    favorites: [],
    closedTabs: [],
    // クイックアクセスのフォルダごとの設定はテスト間で持ち越さない
    settings: {
      ...useAppStore.getState().settings,
      quickAccessShellOnlyPaths: undefined,
      quickAccessBypassPaths: undefined,
    },
  });
});

describe('tabs effects', () => {
  it('close-active: アクティブタブを閉じる', () => {
    boot().send({ type: 'tabs/close-active-requested' });
    expect(useAppStore.getState().tabs.t1).toBeUndefined();
  });

  it('close-active: アクティブタブが無ければ何もしない', () => {
    useAppStore.setState({ activeTabId: null });
    expect(() => boot().send({ type: 'tabs/close-active-requested' })).not.toThrow();
    expect(Object.keys(useAppStore.getState().tabs)).toHaveLength(2);
  });

  it('navigate: 次 / 前のタブへ移動する', () => {
    const m = boot();
    m.send({ type: 'tabs/navigate-requested', direction: 'next' });
    expect(useAppStore.getState().activeTabId).toBe('t2');
    m.send({ type: 'tabs/navigate-requested', direction: 'prev' });
    expect(useAppStore.getState().activeTabId).toBe('t1');
  });

  it('restore / spawn-default: それぞれ対応する action を 1 回だけ呼ぶ', () => {
    const spawn = stubAction('spawnDefaultOrNew');
    const restore = stubAction('restoreLastClosedTab');
    const m = boot();

    m.send({ type: 'tabs/spawn-default-requested' });
    expect(spawn.calls).toHaveLength(1);
    expect(restore.calls).toHaveLength(0);

    m.send({ type: 'tabs/restore-requested' });
    expect(restore.calls).toHaveLength(1);
    expect(spawn.calls).toHaveLength(1);

    spawn.restore();
    restore.restore();
  });

  it('create-tab: 選択中グループにタブを足す', () => {
    boot().send({ type: 'tabs/tab-create-requested' });
    const group = useAppStore.getState().groups.find((g) => g.id === 'g1');
    expect(group?.tabIds).toHaveLength(3);
  });

  it('create-tab: グループが無ければ何もしない', () => {
    useAppStore.setState({ activeGroupId: null });
    expect(() => boot().send({ type: 'tabs/tab-create-requested' })).not.toThrow();
  });

  it('create-group: 連番を振って作り、そのまま選択する', () => {
    const m = boot();
    m.send({ type: 'tabs/group-create-requested' });

    const state = useAppStore.getState();
    expect(state.groups).toHaveLength(2);
    expect(state.groups[1].title).toBe('New Group 1');
    // 作ったグループを選んでおかないと、直後の Ctrl+T が古いグループにタブを作る
    expect(state.activeGroupId).toBe(state.groups[1].id);

    // 連番は既存タイトルの最大値を見る（削除 → 追加で番号が崩れない）
    m.send({ type: 'tabs/group-create-requested' });
    expect(useAppStore.getState().groups[2].title).toBe('New Group 2');
  });

  it('タブの基本操作が store に届く', () => {
    const m = boot();

    m.send({ type: 'tabs/tab-activated', tabId: 't2' });
    expect(useAppStore.getState().activeTabId).toBe('t2');

    m.send({ type: 'tabs/tab-rename-started', tabId: 't2' });
    expect(useAppStore.getState().editingId).toBe('t2');

    m.send({ type: 'tabs/tab-renamed', tabId: 't2', title: '名前' });
    expect(useAppStore.getState().tabs.t2.userTitle).toBe('名前');

    m.send({ type: 'tabs/tab-close-requested', tabId: 't2' });
    expect(useAppStore.getState().tabs.t2).toBeUndefined();
  });

  it('お気に入り登録は Claude の設定まで引き継ぐ', () => {
    // ここが抜けていたため、Claude タブを登録すると自動起動しないお気に入りになっていた
    useAppStore.setState((s) => ({
      tabs: {
        ...s.tabs,
        t1: {
          ...s.tabs.t1,
          userTitle: 'claude タブ',
          shell: 'nu',
          cwd: 'C:\work',
          launchClaude: true,
          bypassPermissions: true,
        },
      },
    }));

    boot().send({ type: 'tabs/tab-favorite-requested', tabId: 't1' });

    const fav = useAppStore.getState().favorites[0];
    expect(fav).toMatchObject({
      title: 'claude タブ',
      shell: 'nu',
      cwd: 'C:\work',
      launchClaude: true,
      bypassPermissions: true,
    });
  });

  it('お気に入り登録: タブのターミナル配色 (themeId) を引き継ぐ', () => {
    useAppStore.setState((s) => ({
      tabs: { ...s.tabs, t1: { ...s.tabs.t1, themeId: 'racker-ember' } },
    }));

    boot().send({ type: 'tabs/tab-favorite-requested', tabId: 't1' });

    expect(useAppStore.getState().favorites[0].themeId).toBe('racker-ember');
  });

  it('お気に入り登録: 上書きの無いタブは themeId 無し (アプリの設定に従う)', () => {
    boot().send({ type: 'tabs/tab-favorite-requested', tabId: 't1' });

    expect(useAppStore.getState().favorites[0].themeId).toBeUndefined();
  });

  it('お気に入り登録: Claude 自動起動が無ければ権限バイパスも落とす', () => {
    useAppStore.setState((s) => ({
      tabs: { ...s.tabs, t1: { ...s.tabs.t1, launchClaude: false, bypassPermissions: true } },
    }));

    boot().send({ type: 'tabs/tab-favorite-requested', tabId: 't1' });

    expect(useAppStore.getState().favorites[0].bypassPermissions).toBeUndefined();
  });

  it('お気に入り登録: 存在しないタブは何もしない', () => {
    expect(() =>
      boot().send({ type: 'tabs/tab-favorite-requested', tabId: 'missing' }),
    ).not.toThrow();
    expect(useAppStore.getState().favorites).toHaveLength(0);
  });

  it('move-tab: 別グループの末尾へ移す', () => {
    useAppStore.setState((s) => ({
      groups: [...s.groups, { id: 'g2', title: 'G2', collapsed: false, tabIds: [] }],
    }));

    boot().send({ type: 'tabs/tab-move-requested', tabId: 't1', toGroupId: 'g2' });

    const state = useAppStore.getState();
    expect(state.groups.find((g) => g.id === 'g2')?.tabIds).toEqual(['t1']);
    expect(state.tabs.t1.groupId).toBe('g2');
  });

  it('move-tab-to-new-group: グループを作ってそこへ移す', () => {
    boot().send({ type: 'tabs/tab-move-to-new-group-requested', tabId: 't1' });

    const state = useAppStore.getState();
    expect(state.groups).toHaveLength(2);
    expect(state.groups[1].tabIds).toEqual(['t1']);
  });

  it('グループ操作が store に届く', () => {
    const m = boot();

    m.send({ type: 'tabs/group-rename-started', groupId: 'g1' });
    expect(useAppStore.getState().editingId).toBe('g1');

    m.send({ type: 'tabs/group-renamed', groupId: 'g1', title: 'フォルダ' });
    expect(useAppStore.getState().groups[0].title).toBe('フォルダ');

    m.send({ type: 'tabs/tab-create-in-group-requested', groupId: 'g1' });
    expect(useAppStore.getState().groups[0].tabIds).toHaveLength(3);
  });

  it('group-activated: 選択中グループが変わる', () => {
    useAppStore.setState((s) => ({
      groups: [...s.groups, { id: 'g2', title: 'G2', collapsed: false, tabIds: [] }],
    }));
    boot().send({ type: 'tabs/group-activated', groupId: 'g2' });
    expect(useAppStore.getState().activeGroupId).toBe('g2');
  });

  it('既定のお気に入りはトグルになる（既定なら解除）', () => {
    const m = boot();
    m.send({
      type: 'tabs/favorite-added',
      favorite: { title: 'A', shell: 'nu' } as never,
    });
    const favId = useAppStore.getState().favorites[0].id;

    m.send({ type: 'tabs/favorite-default-toggled', favoriteId: favId });
    expect(useAppStore.getState().settings.defaultFavoriteId).toBe(favId);

    // 解除は undefined になる (store 側が null を undefined に畳む)
    m.send({ type: 'tabs/favorite-default-toggled', favoriteId: favId });
    expect(useAppStore.getState().settings.defaultFavoriteId).toBeUndefined();
  });

  it('お気に入りの追加 / 書き換え / 削除が store に届く', () => {
    const m = boot();
    m.send({ type: 'tabs/favorite-added', favorite: { title: 'A', shell: 'nu' } as never });
    const favId = useAppStore.getState().favorites[0].id;

    m.send({
      type: 'tabs/favorite-updated',
      favoriteId: favId,
      favorite: { title: 'B', shell: 'nu' } as never,
    });
    expect(useAppStore.getState().favorites[0].title).toBe('B');

    m.send({ type: 'tabs/favorite-remove-requested', favoriteId: favId });
    expect(useAppStore.getState().favorites).toHaveLength(0);
  });

  it('fork-claude-session: いま動いている会話から、元のタブの直後にフォークしたタブを開く (ログの有無を調べられなくても開く)', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce(null);
    useAppStore.setState((s) => ({
      tabs: {
        ...s.tabs,
        t1: { ...s.tabs.t1, claudeSessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab', claudeLiveSessionId: '7df4caf0-ba89-4e46-883d-2f4c45cfa556' },
      },
    }));

    boot().send({ type: 'tabs/claude-fork-requested', tabId: 't1' });

    await vi.waitFor(() => expect(useAppStore.getState().groups[0].tabIds).toHaveLength(3));
    const forkId = useAppStore.getState().groups[0].tabIds[1];
    expect(useAppStore.getState().tabs[forkId]).toMatchObject({
      launchClaude: true,
      claudeForkFrom: '7df4caf0-ba89-4e46-883d-2f4c45cfa556',
    });
  });

  it('fork-claude-session: フォーク元の会話ログが無い (まだ何も送っていない) なら開かない', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce(false);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fork = stubAction('forkClaudeTab');
    useAppStore.setState((s) => ({
      tabs: { ...s.tabs, t1: { ...s.tabs.t1, claudeSessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab' } },
    }));

    boot().send({ type: 'tabs/claude-fork-requested', tabId: 't1' });

    // 「開かない」と決めたところまで待ってから数える
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(fork.calls).toHaveLength(0);
    fork.restore();
    warn.mockRestore();
  });

  it('fork-claude-session: WSL のタブは起動引数の distro で会話ログを探す', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockClear();
    const fork = stubAction('forkClaudeTab');
    useAppStore.setState((s) => ({
      tabs: {
        ...s.tabs,
        t1: {
          ...s.tabs.t1,
          shell: 'wsl.exe',
          args: ['-d', 'Ubuntu-22.04', '--cd', '~/app'],
          claudeSessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab',
        },
      },
    }));

    boot().send({ type: 'tabs/claude-fork-requested', tabId: 't1' });

    await vi.waitFor(() => expect(fork.calls).toHaveLength(1));
    expect(invoke).toHaveBeenCalledWith('claude_transcript_exists', {
      sessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab', cwd: undefined, distro: 'Ubuntu-22.04',
    });
    fork.restore();
  });

  it('fork-claude-session: フォーク元の会話が動いていた場所ごと forkClaudeTab に渡す', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce(true);
    const fork = stubAction('forkClaudeTab');
    useAppStore.setState((s) => ({
      tabs: {
        ...s.tabs,
        t1: {
          ...s.tabs.t1,
          shell: 'wsl.exe',
          args: ['-d', 'Ubuntu', '--cd', '/home/me/app'],
          claudeSessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab',
          // cd した先で動いていた会話
          claudeSessionCwd: '/home/me/app/sub',
          claudeSessionDistro: 'Ubuntu',
        },
      },
    }));

    boot().send({ type: 'tabs/claude-fork-requested', tabId: 't1' });

    await vi.waitFor(() => expect(fork.calls).toHaveLength(1));
    expect(fork.calls[0]).toEqual(['t1', {
      sessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab', cwd: '/home/me/app/sub', distro: 'Ubuntu',
    }]);
    fork.restore();
  });

  it('fork-claude-session: 会話の記録が無いタブでは何もしない', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockClear();
    const fork = stubAction('forkClaudeTab');

    boot().send({ type: 'tabs/claude-fork-requested', tabId: 't1' });

    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
    expect(fork.calls).toHaveLength(0);
    fork.restore();
  });

  it('open-quick-access: 一覧にあるフォルダで claude タブを開く', () => {
    useAppStore.setState({ quickAccess: [{ name: 'dev', path: 'C:/Users/me/dev' }] });
    const before = new Set(Object.keys(useAppStore.getState().tabs));

    boot().send({ type: 'tabs/quick-access-open-requested', path: 'C:/Users/me/dev' });

    const added = Object.values(useAppStore.getState().tabs).filter((t) => !before.has(t.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      userTitle: 'dev',
      cwd: 'C:/Users/me/dev',
      launchClaude: true,
    });
    // 1 クリックで開く導線なので、既定では権限バイパスを付けない
    expect(added[0].bypassPermissions).toBeUndefined();
  });

  it('open-quick-access: claude を起動しない設定のフォルダはシェルだけを開く', () => {
    useAppStore.setState((s) => ({
      quickAccess: [{ name: 'dev', path: 'C:/Users/me/dev' }],
      settings: { ...s.settings, quickAccessShellOnlyPaths: ['C:/Users/me/dev'] },
    }));
    const before = new Set(Object.keys(useAppStore.getState().tabs));

    boot().send({ type: 'tabs/quick-access-open-requested', path: 'C:/Users/me/dev' });

    const added = Object.values(useAppStore.getState().tabs).filter((t) => !before.has(t.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ userTitle: 'dev', cwd: 'C:/Users/me/dev' });
    expect(added[0].launchClaude).not.toBe(true);
  });

  it('quick-access-claude-toggled: フォルダごとの claude 起動を設定に保存して切り替える', () => {
    const m = boot();

    m.send({ type: 'tabs/quick-access-claude-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessShellOnlyPaths).toEqual(['C:/Users/me/dev']);

    m.send({ type: 'tabs/quick-access-claude-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessShellOnlyPaths).toEqual([]);
  });

  it('quick-access-claude-toggled: シェルだけにしたフォルダは権限バイパスも外れ、戻しても復活しない', () => {
    useAppStore.setState((s) => ({
      settings: { ...s.settings, quickAccessBypassPaths: ['C:/Users/me/dev', 'C:/other'] },
    }));
    const m = boot();

    m.send({ type: 'tabs/quick-access-claude-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessBypassPaths).toEqual(['C:/other']);

    m.send({ type: 'tabs/quick-access-claude-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessBypassPaths).toEqual(['C:/other']);
  });

  it('quick-access-bypass-toggled: フォルダごとの権限バイパスを設定に保存して切り替える', () => {
    const m = boot();

    m.send({ type: 'tabs/quick-access-bypass-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessBypassPaths).toEqual(['C:/Users/me/dev']);

    m.send({ type: 'tabs/quick-access-bypass-toggled', path: 'C:/Users/me/dev' });
    expect(useAppStore.getState().settings.quickAccessBypassPaths).toEqual([]);
  });

  it('open-quick-access: バイパスを付けたフォルダは、バイパス付きの claude タブを開く', () => {
    useAppStore.setState((s) => ({
      quickAccess: [{ name: 'dev', path: 'C:/Users/me/dev' }],
      settings: { ...s.settings, quickAccessBypassPaths: ['C:/Users/me/dev'] },
    }));
    const before = new Set(Object.keys(useAppStore.getState().tabs));

    boot().send({ type: 'tabs/quick-access-open-requested', path: 'C:/Users/me/dev' });

    const added = Object.values(useAppStore.getState().tabs).filter((t) => !before.has(t.id));
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ launchClaude: true, bypassPermissions: true });
  });

  it('open-quick-access: 一覧に無いパスでは何も開かない', () => {
    useAppStore.setState({ quickAccess: [] });
    boot().send({ type: 'tabs/quick-access-open-requested', path: 'C:/elsewhere' });
    expect(Object.keys(useAppStore.getState().tabs)).toHaveLength(2);
  });

  it('refresh-quick-access: 取り直した一覧で store を差し替える', async () => {
    const { invoke } = await import('@tauri-apps/api/core');
    vi.mocked(invoke).mockResolvedValueOnce([{ name: 'new', path: 'C:/new' }]);
    useAppStore.setState({ quickAccess: [{ name: 'old', path: 'C:/old' }] });

    boot().send({ type: 'tabs/quick-access-refresh-requested' });

    await vi.waitFor(() =>
      expect(useAppStore.getState().quickAccess).toEqual([{ name: 'new', path: 'C:/new' }]),
    );
    expect(invoke).toHaveBeenCalledWith('list_quick_access');
  });

  it('コンテキストメニュー表示中はどのコマンドも store に届かない', () => {
    const spawn = stubAction('spawnDefaultOrNew');
    const m = boot();

    m.send({ type: 'tabs/context-menu-opened' });
    m.send({ type: 'tabs/spawn-default-requested' });
    m.send({ type: 'tabs/close-active-requested' });

    expect(spawn.calls).toHaveLength(0);
    expect(useAppStore.getState().tabs.t1).toBeDefined();

    // 閉じれば通るようになる
    m.send({ type: 'tabs/context-menu-closed' });
    m.send({ type: 'tabs/spawn-default-requested' });
    expect(spawn.calls).toHaveLength(1);

    spawn.restore();
  });
});

describe('サイドバーの開閉', () => {
  it('押すたびに設定の sidebarHidden を反転する (未設定は表示扱い)', () => {
    useAppStore.setState((s) => ({ settings: { ...s.settings, sidebarHidden: undefined } }));
    const m = boot();

    m.send({ type: 'tabs/sidebar-toggle-clicked' });
    expect(useAppStore.getState().settings.sidebarHidden).toBe(true);

    m.send({ type: 'tabs/sidebar-toggle-requested' });
    expect(useAppStore.getState().settings.sidebarHidden).toBe(false);
  });
});
