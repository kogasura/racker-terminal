import { describe, it, expect } from 'vitest';
import {
  agentTooltip,
  selectFavorites,
  selectGroup,
  selectFolderTemplates,
  selectMoveTargets,
  selectQuickAccess,
  selectSidebar,
  selectSidebarToggle,
  selectTabBar,
  selectTabItem,
  selectTerminalPanes,
  statusDotClassName,
} from './viewModel';
import type { Tab } from '../../types';

// 見た目の仕様をここで固定する。View はこの結果を並べるだけなので、
// レンダリングせずに「どの状態で何が出るか」を確かめられる。

function tab(patch: Partial<Tab> = {}): Tab {
  return { id: 't1', groupId: 'g1', status: 'live', ...patch } as Tab;
}

describe('statusDotClassName', () => {
  it('PTY の状態が基底の色になる', () => {
    expect(statusDotClassName('live')).toContain('--live');
    expect(statusDotClassName('spawning')).toContain('--spawning');
    expect(statusDotClassName('crashed')).toContain('--crashed');
  });

  it('エージェント状態を modifier で重ねる', () => {
    expect(statusDotClassName('live', 'working')).toContain('--agent-working');
  });

  it('idle と未検出は modifier を付けない（何も起きていないことを装飾で主張しない）', () => {
    expect(statusDotClassName('live', 'idle')).toBe(statusDotClassName('live'));
    expect(statusDotClassName('live', undefined)).toBe(statusDotClassName('live'));
  });
});

describe('agentTooltip', () => {
  it('検出していなければ出さない', () => {
    expect(agentTooltip({ agentState: undefined })).toBeUndefined();
  });

  it('応答待ちは理由を添える', () => {
    expect(agentTooltip({ agentState: 'blocked', waitingFor: 'input needed' })).toContain(
      'input needed',
    );
  });

  it('シェルコマンド実行中は working と区別を補う', () => {
    expect(agentTooltip({ agentState: 'working', claudeStatus: 'shell' })).toContain(
      'シェルコマンド',
    );
  });
});

describe('selectTabItem', () => {
  it('タブが無ければ exists: false', () => {
    expect(selectTabItem(undefined, false).exists).toBe(false);
  });

  it('タイトル・状態・編集中を渡す', () => {
    const vm = selectTabItem(tab({ userTitle: 'マイタブ', agentState: 'working' }), true);
    expect(vm).toMatchObject({ exists: true, title: 'マイタブ', isEditing: true, groupId: 'g1' });
    expect(vm.statusClass).toContain('--agent-working');
  });

  it('PR が無ければバッジを出さない', () => {
    expect(selectTabItem(tab(), false).pr).toBeNull();
  });

  it('PR があればラベルと tooltip を組み立てる', () => {
    const vm = selectTabItem(
      tab({ prBranch: 'feat/x', prNumber: 42, prState: 'OPEN', prUrl: 'https://example/42' }),
      false,
    );
    expect(vm.pr).toMatchObject({ label: '#42', url: 'https://example/42' });
  });

  it('Claude セッションの有無でメニューの出し分けを決める', () => {
    expect(selectTabItem(tab(), false).hasClaudeSession).toBe(false);
    expect(selectTabItem(tab({ claudeSessionId: 'abc' }), false).hasClaudeSession).toBe(true);
  });

  it('フォーク元にする会話が分かるタブだけ「会話をフォーク」を出す', () => {
    expect(selectTabItem(tab(), false).canForkClaude).toBe(false);
    expect(selectTabItem(tab({ claudeSessionId: 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab' }), false).canForkClaude).toBe(true);
    expect(selectTabItem(tab({ claudeLiveSessionId: '7df4caf0-ba89-4e46-883d-2f4c45cfa556' }), false).canForkClaude).toBe(true);
    // UUID の形でない ID はシェルへ渡さないので、フォークもさせない
    expect(selectTabItem(tab({ claudeSessionId: 'abc' }), false).canForkClaude).toBe(false);
  });
});

describe('selectMoveTargets', () => {
  it('今いるグループは選ばせない（移動が no-op になるため）', () => {
    const targets = selectMoveTargets(['g1', 'g2'], ['A', 'B'], 'g1');
    expect(targets).toEqual([
      { groupId: 'g1', title: 'A', disabled: true },
      { groupId: 'g2', title: 'B', disabled: false },
    ]);
  });
});

describe('selectGroup', () => {
  const snapshot = { title: 'G', tabCount: 0, agentState: undefined, isActive: true };

  it('グループが無ければ exists: false', () => {
    expect(selectGroup(null, false, 2, false).exists).toBe(false);
  });

  it('空のグループは、2 個以上あるときだけ閉じられる', () => {
    expect(selectGroup(snapshot, false, 2, false).canDelete).toBe(true);
    // 最後の 1 個は残す (グループが 0 になるとタブの置き場が無くなる)
    expect(selectGroup(snapshot, false, 1, false).canDelete).toBe(false);
  });

  it('タブが残っていれば閉じられない', () => {
    expect(selectGroup({ ...snapshot, tabCount: 1 }, false, 3, false).canDelete).toBe(false);
  });

  it('代表エージェント状態と選択状態をそのまま渡す', () => {
    const vm = selectGroup({ ...snapshot, agentState: 'blocked' }, true, 2, true);
    expect(vm).toMatchObject({ agentState: 'blocked', isActive: true, isEditing: true, isDraggingTab: true });
  });
});

describe('selectFavorites', () => {
  const favs = [
    { id: 'f1', title: 'A', shell: 'nu' },
    { id: 'f2', title: 'B', shell: 'nu' },
  ] as never as Parameters<typeof selectFavorites>[0];

  it('空なら isEmpty', () => {
    expect(selectFavorites([], null)).toEqual({ items: [], isEmpty: true });
  });

  it('既定のお気に入りに印を付ける', () => {
    const vm = selectFavorites(favs, 'f2');
    expect(vm.items.map((i) => i.isDefault)).toEqual([false, true]);
    expect(vm.isEmpty).toBe(false);
  });

  it('既定が未設定ならどれにも印が付かない', () => {
    expect(selectFavorites(favs, undefined).items.every((i) => !i.isDefault)).toBe(true);
  });

  it('claude を起動するお気に入りにだけ claude の印を付ける', () => {
    const mixed = [
      { id: 'f1', title: 'A', shell: 'nu', launchClaude: true },
      { id: 'f2', title: 'B', shell: 'nu', launchClaude: false },
      { id: 'f3', title: 'C', shell: 'nu' },
    ] as never as Parameters<typeof selectFavorites>[0];
    expect(selectFavorites(mixed, null).items.map((i) => i.launchClaude)).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe('selectTerminalPanes', () => {
  it('1 つも無ければプレースホルダを出す', () => {
    expect(selectTerminalPanes({}, null).isEmpty).toBe(true);
  });

  it('アクティブなタブに印を付ける', () => {
    const t1 = tab({ id: 't1' });
    const t2 = tab({ id: 't2' });
    const vm = selectTerminalPanes({ t1, t2 }, 't2');
    expect(vm.isEmpty).toBe(false);
    expect(vm.panes.map((p) => p.isActive)).toEqual([false, true]);
  });
});

describe('selectFolderTemplates', () => {
  it('インストール済み WSL distro が先頭に並ぶ', () => {
    const vm = selectFolderTemplates(['Ubuntu-22.04']);
    expect(vm[0]).toEqual({ templateId: 'wsl-Ubuntu-22.04', label: 'WSL: Ubuntu-22.04' });
    // 静的なテンプレート (Nushell など) も後ろに続く
    expect(vm.length).toBeGreaterThan(1);
  });

  it('distro が無ければ静的なテンプレートだけになる', () => {
    expect(selectFolderTemplates([]).every((t) => !t.templateId.startsWith('wsl-'))).toBe(true);
  });
});

describe('selectQuickAccess', () => {
  it('1 件も無ければセクションごと出さない', () => {
    expect(selectQuickAccess([], {})).toEqual({ visible: false, items: [] });
  });

  it('表示名を並べ、tooltip にはパスを添える (同名フォルダを見分けるため)', () => {
    const vm = selectQuickAccess(
      [
        { name: 'output', path: 'C:/a/output' },
        { name: 'output', path: 'C:/b/output' },
      ],
      {},
    );
    expect(vm.visible).toBe(true);
    expect(vm.items.map((i) => i.name)).toEqual(['output', 'output']);
    expect(vm.items[0].tooltip).toContain('C:/a/output');
    expect(vm.items[1].tooltip).toContain('C:/b/output');
  });

  it('claude を起動するフォルダにだけ印を付け、tooltip でも何が起きるかを書き分ける', () => {
    const vm = selectQuickAccess(
      [
        { name: 'a', path: 'C:/a' },
        { name: 'b', path: 'C:/b' },
      ],
      { quickAccessShellOnlyPaths: ['C:/b'] },
    );
    expect(vm.items.map((i) => i.launchClaude)).toEqual([true, false]);
    expect(vm.items[0].tooltip).toBe('C:/a で claude を開く');
    expect(vm.items[1].tooltip).toBe('C:/b を開く');
  });

  it('バイパスを付けるフォルダは tooltip で知らせ、claude を起動しないフォルダでは付かない', () => {
    const vm = selectQuickAccess(
      [
        { name: 'a', path: 'C:/a' },
        { name: 'b', path: 'C:/b' },
        { name: 'c', path: 'C:/c' },
      ],
      { quickAccessShellOnlyPaths: ['C:/c'], quickAccessBypassPaths: ['C:/a', 'C:/c'] },
    );
    expect(vm.items.map((i) => i.bypass)).toEqual([true, false, false]);
    expect(vm.items[0].tooltip).toBe('C:/a で claude を開く（権限バイパス）');
    expect(vm.items[2].tooltip).toBe('C:/c を開く');
  });
});

describe('selectSidebar / selectTabBar', () => {
  it('サイドバーはグループ一覧とドラッグ中かを渡す', () => {
    expect(selectSidebar(['g1'], true, undefined)).toEqual({
      visible: true,
      groupIds: ['g1'],
      isDraggingTab: true,
    });
  });

  it('サイドバーは隠す設定のときだけ消える (未設定は表示)', () => {
    expect(selectSidebar([], false, undefined).visible).toBe(true);
    expect(selectSidebar([], false, false).visible).toBe(true);
    expect(selectSidebar([], false, true).visible).toBe(false);
  });

  it('開閉ボタンは、押したら何が起きるかを名前にする', () => {
    expect(selectSidebarToggle(undefined)).toEqual({
      expanded: true,
      label: 'サイドバーを隠す (Ctrl+Shift+B)',
    });
    expect(selectSidebarToggle(true)).toEqual({
      expanded: false,
      label: 'サイドバーを表示 (Ctrl+Shift+B)',
    });
  });

  it('タブバーはグループが無ければ出さない', () => {
    expect(selectTabBar(null, [], null).visible).toBe(false);
    expect(selectTabBar('g1', ['t1'], 't1')).toEqual({
      visible: true,
      tabIds: ['t1'],
      activeTabId: 't1',
    });
  });
});
