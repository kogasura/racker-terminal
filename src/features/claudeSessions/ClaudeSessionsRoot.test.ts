import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

import { invoke } from '@tauri-apps/api/core';
import { reflectSessions } from './ClaudeSessionsRoot';
import type { ClaudeSession } from '../../lib/claudeSessions';
import { claudeForkSourceId, planClaudeLaunch } from '../../lib/claudeLaunch';
import { computeClaudeLaunch } from '../terminalLaunch/launchPlan';
import { useAppStore } from '../../store/appStore';

const RECORDED = 'aab34766-6f27-4fce-ba6d-3c77f2dbcfab';
const MANUAL = '7df4caf0-ba89-4e46-883d-2f4c45cfa556';
const CWD = 'C:\\Users\\me\\dev\\racker-terminal';
/** タブの PTY が起動した時刻（時計を固定して決める） */
const LIVE_SINCE = 1_795_569_285_000;
/** 打ち直した claude が始まった時刻（PTY 起動の 9 分後） */
const RELAUNCHED_AT = LIVE_SINCE + 540_000;

/** invoke のうち claude_transcript_exists だけに答える。 */
function transcriptExistsReturns(value: boolean | null): void {
  vi.mocked(invoke).mockImplementation(async (cmd) => {
    if (cmd === 'claude_transcript_exists') return value;
    throw new Error(`unexpected invoke: ${cmd}`);
  });
}

function transcriptCalls(): number {
  return vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'claude_transcript_exists').length;
}

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(LIVE_SINCE);
  useAppStore.setState({
    groups: [],
    tabs: {},
    favorites: [],
    activeTabId: null,
    activeGroupId: null,
    lastActiveTabByGroup: {},
    editingId: null,
    closedTabs: [],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * 起動時の `--resume RECORDED` が失敗したあと、同じタブで自分で claude を打ち直した状態を作る。
 * PTY は LIVE_SINCE に起動し、時計は打ち直した直後まで進めておく。
 */
function relaunchedTabScenario() {
  const g = useAppStore.getState().createGroup('G');
  const tabId = useAppStore.getState().createTab(g, {
    launchClaude: true,
    claudeSessionId: RECORDED,
    cwd: CWD,
    shell: 'nu',
  });
  useAppStore.getState().setTabStatus(tabId, 'live', 'pty-1');
  vi.setSystemTime(RELAUNCHED_AT + 1_000);
  const session: ClaudeSession = {
    sessionId: MANUAL,
    cwd: CWD,
    status: 'busy',
    startedAt: RELAUNCHED_AT,
    updatedAt: RELAUNCHED_AT,
  };
  return { tabId, session };
}

/** ClaudeSessionsRoot の巡回 1 回ぶんを、本体と同じ関数で通す。 */
function pollOnce(sessions: ClaudeSession[], known = new Set<string>()) {
  return reflectSessions(sessions, [], known, () => false);
}

describe('reflectSessions — --resume が失敗して打ち直した Claude タブ', () => {
  it('記録した会話のログが無ければ、いま動いている会話へ乗り換え、次の起動でそれを resume する', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);

    await pollOnce([session]);

    const tab = useAppStore.getState().tabs[tabId];
    expect(tab.claudeSessionId).toBe(MANUAL);
    // 再起動したときに開く会話（修正前は RECORDED を開こうとして失敗していた）
    expect(planClaudeLaunch(tab, { now: Date.now() })).toEqual({
      kind: 'resume', sessionId: MANUAL, bypass: false,
    });
    expect(vi.mocked(invoke)).toHaveBeenCalledWith('claude_transcript_exists', {
      sessionId: RECORDED, cwd: CWD, distro: undefined,
    });
  });

  it('乗り換えたあとの巡回では問い合わせず、タブも書き換えない（I/O と再レンダーを増やさない）', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);
    const known = new Set<string>();

    await pollOnce([session], known);
    const afterFirst = useAppStore.getState().tabs[tabId];
    await pollOnce([session], known);
    await pollOnce([session], known);

    expect(transcriptCalls()).toBe(1);
    expect(useAppStore.getState().tabs[tabId]).toBe(afterFirst);
  });

  it('PTY の起動と同時刻に始まった claude も、タブの中で始まったものとして扱う', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);

    await pollOnce([{ ...session, startedAt: LIVE_SINCE }]);

    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(MANUAL);
  });

  it('記録した会話のログが残っていれば乗り換えない（--resume で戻れるほうを優先する）', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(true);

    await pollOnce([session]);

    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(RECORDED);
  });

  it('ログがあると分かった ID は次の巡回から問い合わせ直さない', async () => {
    const { session } = relaunchedTabScenario();
    transcriptExistsReturns(true);
    const known = new Set<string>();

    await pollOnce([session], known);
    await pollOnce([session], known);

    expect(transcriptCalls()).toBe(1);
  });

  it('ログの有無を調べられなければ乗り換えず、次の巡回で問い合わせ直す', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(null);
    const known = new Set<string>();

    await pollOnce([session], known);
    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(RECORDED);

    // 一時的に調べられなかっただけなら、次に分かった時点で直る
    transcriptExistsReturns(false);
    await pollOnce([session], known);
    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(MANUAL);
  });

  it('タブを開く前から別の場所で動いていた claude には乗り換えない', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);

    await pollOnce([{ ...session, startedAt: LIVE_SINCE - 60_000 }]);

    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(RECORDED);
    expect(transcriptCalls()).toBe(0);
  });

  it('同じフォルダに claude が 2 つ動いている（1 対 1 でない）なら乗り換えない', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);
    const other = { ...session, sessionId: '11111111-2222-4333-8444-555555555555' };

    await pollOnce([session, other]);

    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(RECORDED);
    expect(transcriptCalls()).toBe(0);
  });

  it('記録した会話そのものが動いているタブは何も問い合わせない（通常の Claude タブ）', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);

    await pollOnce([{ ...session, sessionId: RECORDED }]);

    expect(useAppStore.getState().tabs[tabId].claudeSessionId).toBe(RECORDED);
    expect(transcriptCalls()).toBe(0);
  });

  it('問い合わせのあいだに巡回が止められたら、何も反映しない', async () => {
    const { tabId, session } = relaunchedTabScenario();
    transcriptExistsReturns(false);
    const before = useAppStore.getState().tabs[tabId];

    const result = await reflectSessions([session], [], new Set(), () => true);

    expect(result).toBeNull();
    expect(useAppStore.getState().tabs[tabId]).toBe(before);
  });
});

// --- 会話をフォークして新しいタブで開く ---

/** 会話ログがあることになっている ID だけ true を返す。 */
function transcriptsExist(ids: readonly string[]): void {
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    if (cmd !== 'claude_transcript_exists') throw new Error(`unexpected invoke: ${cmd}`);
    return ids.includes((args as { sessionId: string }).sessionId);
  });
}

/** 元のタブの中で /clear して、記録 (RECORDED) とは別の会話 (MANUAL) が動いている状態。 */
function sourceTabWithClearedConversation() {
  const g = useAppStore.getState().createGroup('G');
  const sourceId = useAppStore.getState().createTab(g, {
    userTitle: 'racker',
    launchClaude: true,
    claudeSessionId: RECORDED,
    bypassPermissions: true,
    cwd: CWD,
    shell: 'nu',
  });
  // 発番した会話は /clear の前に観測済みで、その場所が記録されている
  useAppStore.setState((s) => ({
    tabs: { ...s.tabs, [sourceId]: { ...s.tabs[sourceId], claudeSessionCwd: CWD } },
  }));
  useAppStore.getState().setTabStatus(sourceId, 'live', 'pty-1');
  vi.setSystemTime(RELAUNCHED_AT + 1_000);
  const live: ClaudeSession = {
    sessionId: MANUAL,
    cwd: CWD,
    status: 'idle',
    startedAt: RELAUNCHED_AT,
    updatedAt: RELAUNCHED_AT,
  };
  return { sourceId, live };
}

describe('会話のフォーク — 元のタブで動いている会話から分かれ、再起動しても続きが開く', () => {
  it('画面に出ている会話からフォークし、ログができるまではフォークし直し、できたら resume に戻る', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    // 記録した会話も、いま動いている会話もログがある
    transcriptsExist([RECORDED, MANUAL]);
    await pollOnce([live]);

    // 1. フォーク元は、記録 (RECORDED) ではなく画面に出ている会話 (MANUAL)
    const source = useAppStore.getState().tabs[sourceId];
    expect(source.claudeSessionId).toBe(RECORDED);
    expect(claudeForkSourceId(source)).toBe(MANUAL);

    // 2. 新しいタブは元の直後に開き、権限バイパスも引き継ぐ
    const forkId = useAppStore.getState().forkClaudeTab(sourceId, { sessionId: MANUAL })!;
    const group = useAppStore.getState().groups.find((g) => g.tabIds.includes(sourceId))!;
    expect(group.tabIds).toEqual([sourceId, forkId]);
    expect(useAppStore.getState().activeTabId).toBe(forkId);

    // 3. 起動コマンドはフォーク。フォーク先の ID はここで発番して保存する
    const first = computeClaudeLaunch(forkId, undefined);
    const forked = useAppStore.getState().tabs[forkId].claudeSessionId!;
    expect(first.bootstrap).toBe(
      `claude --resume ${MANUAL} --fork-session --session-id ${forked} --dangerously-skip-permissions`,
    );

    // 4. 何も送らないうちに再起動しても、同じ ID でフォークし直す (存在しない会話を resume しない)
    expect(computeClaudeLaunch(forkId, undefined).bootstrap).toBe(first.bootstrap);

    // 5. フォーク先の claude が動き、まだログが無い巡回ではフォーク待ちのまま
    useAppStore.getState().setTabStatus(forkId, 'live', 'pty-2');
    const forkSession: ClaudeSession = { ...live, sessionId: forked, startedAt: Date.now() };
    await pollOnce([live, forkSession]);
    expect(useAppStore.getState().tabs[forkId].claudeForkFrom).toBe(MANUAL);

    // 6. 最初のメッセージでログができたら、フォーク待ちを解いて普通に resume する
    transcriptsExist([RECORDED, MANUAL, forked]);
    await pollOnce([live, forkSession]);
    const forkTab = useAppStore.getState().tabs[forkId];
    expect(forkTab.claudeForkFrom).toBeUndefined();
    expect(planClaudeLaunch(forkTab, { now: Date.now() })).toEqual({
      kind: 'resume', sessionId: forked, bypass: true,
    });
    // 元のタブは自分の会話を持ったまま (フォークで巻き込まない)
    expect(useAppStore.getState().tabs[sourceId].claudeLiveSessionId).toBe(MANUAL);
  });

  it('フォーク先の claude が止まったあとでも、記録した場所でログを確かめてフォーク待ちを解く', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    transcriptsExist([RECORDED, MANUAL]);
    await pollOnce([live]);
    const forkId = useAppStore.getState().forkClaudeTab(sourceId, { sessionId: MANUAL })!;
    computeClaudeLaunch(forkId, undefined);
    const forked = useAppStore.getState().tabs[forkId].claudeSessionId!;
    useAppStore.getState().setTabStatus(forkId, 'live', 'pty-2');
    await pollOnce([live, { ...live, sessionId: forked, startedAt: Date.now() }]);

    // メッセージを送ってすぐ /exit した (ログはあるが、もう動いていない)
    transcriptsExist([RECORDED, MANUAL, forked]);
    await pollOnce([live]);

    expect(useAppStore.getState().tabs[forkId].claudeForkFrom).toBeUndefined();
  });

  it('一度も観測できていないフォーク先は調べない (WSL の distro が分からないまま探さない)', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    transcriptsExist([RECORDED, MANUAL]);
    await pollOnce([live]);
    const forkId = useAppStore.getState().forkClaudeTab(sourceId, { sessionId: MANUAL })!;
    computeClaudeLaunch(forkId, undefined);
    const forked = useAppStore.getState().tabs[forkId].claudeSessionId!;
    vi.mocked(invoke).mockClear();

    await pollOnce([live]);

    expect(vi.mocked(invoke)).not.toHaveBeenCalledWith(
      'claude_transcript_exists',
      expect.objectContaining({ sessionId: forked }),
    );
    expect(useAppStore.getState().tabs[forkId].claudeForkFrom).toBe(MANUAL);
  });
});

describe('会話のフォーク — 画面の会話を言い切れないときはフォークさせない', () => {
  it('/clear したタブと同じフォルダに別のタブがあると、古い会話から黙って分かれずフォークを出さない', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    // 同じフォルダの素のシェルタブ (1 対 1 に決まらなくなる)
    const g = useAppStore.getState().tabs[sourceId].groupId;
    useAppStore.getState().createTab(g, { cwd: CWD, shell: 'nu' });
    transcriptsExist([RECORDED, MANUAL]);

    await pollOnce([live]);

    const source = useAppStore.getState().tabs[sourceId];
    expect(source.claudeLiveSessionId).toBeNull();
    expect(claudeForkSourceId(source)).toBeNull();
  });

  it('claude を終えたタブは、タブより前から動いていた外部の claude の会話をフォーク元にしない', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    transcriptsExist([RECORDED, MANUAL]);
    // VS Code などで、タブを開く前から同じフォルダで動いている claude
    const outside = { ...live, startedAt: LIVE_SINCE - 60_000 };

    await pollOnce([outside]);

    expect(claudeForkSourceId(useAppStore.getState().tabs[sourceId])).toBeNull();
  });

  it('claude が動いていなければ、記録している会話 (次に再開する会話) から分かれる', async () => {
    const { sourceId } = sourceTabWithClearedConversation();
    transcriptsExist([RECORDED]);

    await pollOnce([]);

    expect(claudeForkSourceId(useAppStore.getState().tabs[sourceId])).toBe(RECORDED);
  });

  it('フォーク先のログが「まだ無い」と分かったら、何か起きるまで探し直さない', async () => {
    const { sourceId, live } = sourceTabWithClearedConversation();
    transcriptsExist([RECORDED, MANUAL]);
    await pollOnce([live]);
    const forkId = useAppStore.getState().forkClaudeTab(sourceId, { sessionId: MANUAL })!;
    computeClaudeLaunch(forkId, undefined);
    const forked = useAppStore.getState().tabs[forkId].claudeSessionId!;
    useAppStore.getState().setTabStatus(forkId, 'live', 'pty-2');
    const idle: ClaudeSession = { ...live, sessionId: forked, status: 'idle', startedAt: Date.now() };
    const known = new Set<string>();
    const probes = new Map<string, string>();
    const poll = (s: ClaudeSession) => reflectSessions([live, s], [], known, () => false, probes);
    const forkProbes = () =>
      vi.mocked(invoke).mock.calls.filter(
        ([cmd, args]) =>
          cmd === 'claude_transcript_exists' && (args as { sessionId: string }).sessionId === forked,
      ).length;

    await poll(idle);
    await poll(idle);
    await poll(idle);
    expect(forkProbes()).toBe(1);

    // メッセージを送ると状態が変わるので、確かめ直してフォーク待ちを解く
    transcriptsExist([RECORDED, MANUAL, forked]);
    await poll({ ...idle, status: 'busy' });
    expect(useAppStore.getState().tabs[forkId].claudeForkFrom).toBeUndefined();
  });
});

describe('reflectSessions — cd した先で手動起動した claude を、起動したタブに記録する', () => {
  const FUNDIT = '/home/me/fundit-wsl';

  /** 同じフォルダで開いた WSL の手動タブを 4 枚作り、それぞれの PTY を起動済みにする。 */
  function fourWslTabsInSameFolder(): string[] {
    const g = useAppStore.getState().createGroup('G');
    return [1, 2, 3, 4].map((n) => {
      const tabId = useAppStore.getState().createTab(g, {
        shell: 'wsl.exe',
        args: ['-d', 'Ubuntu', '--cd', FUNDIT],
      });
      useAppStore.getState().setTabStatus(tabId, 'live', `pty-${n}`);
      return tabId;
    });
  }

  it('サブフォルダで動く claude が PTY で確定し、そのタブだけに ID と cd 先のフォルダが記録される', async () => {
    const tabIds = fourWslTabsInSameFolder();
    const session: ClaudeSession = {
      sessionId: MANUAL,
      cwd: `${FUNDIT}/gendama`,
      distro: 'Ubuntu',
      status: 'idle',
      startedAt: LIVE_SINCE,
      updatedAt: LIVE_SINCE,
      ptyId: 'pty-3',
      kind: 'interactive',
    };

    await reflectSessions([session], ['Ubuntu'], new Set(), () => false);

    const tabs = useAppStore.getState().tabs;
    const target = tabs[tabIds[2]];
    expect(target.claudeSessionId).toBe(MANUAL);
    expect(target.claudeSessionCwd).toBe(`${FUNDIT}/gendama`);
    expect(target.claudeSessionDistro).toBe('Ubuntu');
    expect(target.claudeSessionLive).toBe(true);
    // 同じフォルダの他のタブは、そのセッションを掴まない
    for (const other of [tabIds[0], tabIds[1], tabIds[3]]) {
      expect(tabs[other].claudeSessionId).toBeUndefined();
    }
  });
});
