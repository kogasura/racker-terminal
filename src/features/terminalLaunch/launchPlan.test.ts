import { describe, it, expect, beforeEach } from 'vitest';
import {
  cwdBasename,
  sanitizeSessionName,
  buildWslClaudeArgs,
  buildClaudeCommand,
  computeClaudeLaunch,
} from './launchPlan';
import { useAppStore } from '../../store/appStore';
import type { Tab } from '../../types';
import { isWslShell } from '../../lib/profileTemplates';
import { isWslShell as isWslShellSrc } from '../../lib/profileTemplates';

describe('cwdBasename', () => {
  it('POSIX パスの末尾フォルダ名を返す', () => {
    expect(cwdBasename('/home/user/projects/racker-terminal')).toBe('racker-terminal');
  });

  it('Windows パスの末尾フォルダ名を返す', () => {
    expect(cwdBasename('C:\\Users\\foo\\dev\\my-app')).toBe('my-app');
  });

  it('末尾スラッシュ・重複区切りを無視する', () => {
    expect(cwdBasename('/a/b/c//')).toBe('c');
    expect(cwdBasename('C:\\a\\b\\')).toBe('b');
  });

  it('~ は除外する', () => {
    expect(cwdBasename('~')).toBeNull();
  });

  it('undefined / 空文字は null', () => {
    expect(cwdBasename(undefined)).toBeNull();
    expect(cwdBasename('')).toBeNull();
  });
});

describe('sanitizeSessionName', () => {
  it('通常の名前はそのまま（英数・ハイフン・アンダースコア）', () => {
    expect(sanitizeSessionName('auth-refactor_2')).toBe('auth-refactor_2');
  });

  it('空白はハイフンに置換する', () => {
    expect(sanitizeSessionName('my feature work')).toBe('my-feature-work');
  });

  it('日本語（unicode 文字）は保持する', () => {
    expect(sanitizeSessionName('認証まわり')).toBe('認証まわり');
  });

  it('シェルメタ文字・引用符は除去する（injection 防止）', () => {
    // `;`, `$`, バッククォート, 引用符, パイプ等が混ざっても安全なトークンになる
    expect(sanitizeSessionName('x; rm -rf /')).toBe('x-rm-rf');
    expect(sanitizeSessionName('a$(whoami)b')).toBe('awhoamib');
    expect(sanitizeSessionName('na"me`cmd`')).toBe('namecmd');
  });

  it('60 文字に切り詰める', () => {
    const long = 'a'.repeat(100);
    expect(sanitizeSessionName(long)?.length).toBe(60);
  });

  it('空・null・サニタイズ後に空になるものは null', () => {
    expect(sanitizeSessionName(null)).toBeNull();
    expect(sanitizeSessionName(undefined)).toBeNull();
    expect(sanitizeSessionName('   ')).toBeNull();
    expect(sanitizeSessionName('"\'`$;|&')).toBeNull();
  });
});

describe('isWslShell (re-export)', () => {
  // 振る舞いの網羅テストは profileTemplates.test.ts 側にあるため、
  // ここでは TerminalPane が実体を素通しで再エクスポートしていることだけ検証する。
  it('profileTemplates の実体をそのまま再エクスポートしている', () => {
    expect(isWslShell).toBe(isWslShellSrc);
  });
});

describe('buildClaudeCommand', () => {
  it('新規セッション: --session-id と -n を組み立てる', () => {
    expect(buildClaudeCommand({ sessionId: 'abc', name: 'uranus2' })).toBe(
      'claude --session-id abc -n uranus2',
    );
  });

  it('resume: --resume を組み立てる', () => {
    expect(buildClaudeCommand({ resume: 'xyz' })).toBe('claude --resume xyz');
  });

  it('bypass=true で --dangerously-skip-permissions を末尾に付ける（新規/resume 両方）', () => {
    expect(buildClaudeCommand({ sessionId: 'abc', name: 'n' }, { bypass: true })).toBe(
      'claude --session-id abc -n n --dangerously-skip-permissions',
    );
    expect(buildClaudeCommand({ resume: 'xyz' }, { bypass: true })).toBe(
      'claude --resume xyz --dangerously-skip-permissions',
    );
  });

  it('bypass=false / 未指定では付けない', () => {
    expect(buildClaudeCommand({ resume: 'xyz' }, { bypass: false })).toBe('claude --resume xyz');
    expect(buildClaudeCommand({ resume: 'xyz' }, {})).toBe('claude --resume xyz');
    expect(buildClaudeCommand({ resume: 'xyz' })).toBe('claude --resume xyz');
  });
});

describe('buildClaudeCommand — フォーク', () => {
  it('フォーク元を --resume し、--fork-session でフォーク先の ID を渡す', () => {
    expect(buildClaudeCommand({ fork: 'src', sessionId: 'new' })).toBe(
      'claude --resume src --fork-session --session-id new',
    );
    expect(buildClaudeCommand({ fork: 'src', sessionId: 'new' }, { bypass: true })).toBe(
      'claude --resume src --fork-session --session-id new --dangerously-skip-permissions',
    );
  });
});

describe('buildWslClaudeArgs', () => {
  it('baseArgs の末尾に直接 exec 起動コマンドを注入する', () => {
    const out = buildWslClaudeArgs(
      ['-d', 'Ubuntu-22.04', '--cd', '~/jdf-dev/uranus2/server'],
      'claude --session-id abc -n uranus2',
    );
    expect(out).toEqual([
      '-d', 'Ubuntu-22.04', '--cd', '~/jdf-dev/uranus2/server',
      '--', 'bash', '-ic', 'claude --session-id abc -n uranus2; exec "$SHELL"',
    ]);
  });

  it('resume コマンドも同様に注入する', () => {
    const out = buildWslClaudeArgs(['-d', 'Ubuntu-22.04', '--cd', '~'], 'claude --resume xyz');
    expect(out[out.length - 1]).toBe('claude --resume xyz; exec "$SHELL"');
    expect(out.slice(-4, -1)).toEqual(['--', 'bash', '-ic']);
  });

  it('baseArgs が undefined でも動く', () => {
    const out = buildWslClaudeArgs(undefined, 'claude --resume xyz');
    expect(out).toEqual(['--', 'bash', '-ic', 'claude --resume xyz; exec "$SHELL"']);
  });

  it('既に -- を含む場合は注入せず baseArgs を同一参照で返す（明示コマンド尊重）', () => {
    const base = ['-d', 'Ubuntu-22.04', '--', 'bash', '-lc', 'echo hi'];
    const out = buildWslClaudeArgs(base, 'claude --resume xyz');
    expect(out).toEqual(base);
    // computeClaudeLaunch は `wslArgs === baseArgs` で「注入できなかった」を判定し
    // タイプ送信へフォールバックするため、同一参照で返すことが契約 (レビュー B1)。
    expect(out).toBe(base);
  });
});

describe('computeClaudeLaunch — 手動タブを claude が動いていた場所で再開する', () => {
  const SESS = '3f359448-17ed-4b3c-add4-5d85007efc91';
  const RESUME = `claude --resume ${SESS}`;

  /** 直前まで claude が動いていた手動タブを store に置く。 */
  function putTab(overrides: Partial<Tab>): Tab {
    const tab: Tab = {
      id: 't1',
      groupId: 'g1',
      status: 'spawning',
      claudeSessionId: SESS,
      claudeSessionLive: true,
      claudeSeenAt: Date.now() - 60_000,
      ...overrides,
    };
    useAppStore.setState({ tabs: { t1: tab } });
    return tab;
  }

  beforeEach(() => {
    useAppStore.setState({ tabs: {} });
  });

  it('WSL: --cd を記録した場所に差し替えて直接 exec し、spawn の cwd は入れない', () => {
    const tab = putTab({
      shell: 'wsl.exe',
      args: ['-d', 'Ubuntu-22.04', '--cd', '/home/u/p'],
      cwd: 'C:\\Users\\u',
      claudeSessionCwd: '/home/u/p/sub',
      claudeSessionDistro: 'Ubuntu-22.04',
    });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: [
        '-d', 'Ubuntu-22.04', '--cd', '/home/u/p/sub',
        '--', 'bash', '-ic', `${RESUME}; exec "$SHELL"`,
      ],
      bootstrap: undefined,
      cwd: undefined,
    });
    // 永続化している起動引数は書き換えない (その回の起動だけ場所を移す)
    expect(tab.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/home/u/p']);
    expect(useAppStore.getState().tabs.t1.args).toEqual(['-d', 'Ubuntu-22.04', '--cd', '/home/u/p']);
  });

  it('WSL: args に -- があるときは --cd だけ差し替え、タイプ送信 (bootstrap) に倒れる', () => {
    const tab = putTab({
      shell: 'wsl.exe',
      args: ['-d', 'Ubuntu-22.04', '--cd', '/home/u/p', '--', 'nu'],
      claudeSessionCwd: '/home/u/p/sub',
      claudeSessionDistro: 'Ubuntu-22.04',
    });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: ['-d', 'Ubuntu-22.04', '--cd', '/home/u/p/sub', '--', 'nu'],
      bootstrap: RESUME,
      cwd: undefined,
    });
  });

  it('Windows: 記録が別のフォルダなら、その回の spawn の cwd をそのフォルダにする', () => {
    const tab = putTab({
      shell: 'nu',
      cwd: 'C:\\dev\\app',
      claudeSessionCwd: 'C:\\dev\\app\\sub',
    });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: undefined,
      bootstrap: RESUME,
      cwd: 'C:\\dev\\app\\sub',
    });
    expect(useAppStore.getState().tabs.t1.cwd).toBe('C:\\dev\\app');
  });

  it('Windows: 記録がタブと同じフォルダなら cwd は差し替えない', () => {
    const tab = putTab({ shell: 'nu', cwd: 'C:\\dev\\app', claudeSessionCwd: 'C:\\dev\\app' });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: undefined,
      bootstrap: RESUME,
      cwd: undefined,
    });
  });

  it('Claude タブは記録した場所が違ってもタブの場所で起動する', () => {
    const tab = putTab({
      launchClaude: true,
      shell: 'wsl.exe',
      args: ['-d', 'Ubuntu-22.04', '--cd', '/home/u/p'],
      claudeSessionCwd: '/home/u/p/sub',
      claudeSessionDistro: 'Ubuntu-22.04',
    });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: [
        '-d', 'Ubuntu-22.04', '--cd', '/home/u/p',
        '--', 'bash', '-ic', `${RESUME}; exec "$SHELL"`,
      ],
      bootstrap: undefined,
      cwd: undefined,
    });
  });

  it('場所が使えず階層も違えば何も起動しない', () => {
    const tab = putTab({ shell: 'nu', cwd: 'C:\\dev\\app', claudeSessionCwd: '/home/u/p' });
    expect(computeClaudeLaunch('t1', tab.args)).toEqual({
      args: undefined,
      bootstrap: undefined,
      cwd: undefined,
    });
  });
});
