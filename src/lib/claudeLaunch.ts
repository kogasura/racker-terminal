import type { Tab } from '../types';
import { claudeLocationFor, type ClaudeLocation } from './claudeLocation';
import { cwdMatches, isSessionId, tabDistro, type TabForMatch } from './claudeSessions';
import { isWslShell } from './profileTemplates';

/**
 * タブを spawn するときに claude をどう起動するかの判断。
 *
 * 起動側 (TerminalPane.computeClaudeLaunch) から判断だけを切り出した純関数。
 * 分けている理由は 2 つある:
 *
 * 1. **新規 UUID の誤発番を構造的に禁じるため。** 手動起動タブの復元は
 *    「既に持っている ID で `--resume` する」だけであって、新しい会話を
 *    始めてよいわけではない。判断を `kind` に閉じ込めることで、
 *    resume の経路から crypto.randomUUID() へ到達できなくなる
 *    （発番は `new` を受け取ったときにしか書かれていない）。
 * 2. **テストできるようにするため。** computeClaudeLaunch は store と
 *    crypto を触るので単体テストが重い。判定表そのものはここで固定する。
 */
export type ClaudeLaunchPlan =
  /** 何も起動しない（素のシェルで開く）。 */
  | { kind: 'none' }
  /** 新しい会話を始める。UUID の発番と保存は呼び出し側の責務。 */
  | { kind: 'new' }
  /**
   * 既存の会話を再開する。**ここから新規発番は絶対に起きない**。
   *
   * `location` は、手動起動タブで **claude が動いていた場所へ移して再開するときだけ** 入る
   * （タブの場所で再開するときはキーごと無い）。claudeLocation.claudeLocationFor が
   * 同じ側か・パスの形を確かめて返した値をそのまま持つ。どちらの側のパスかを
   * kind ごと渡すので、起動側でタブのシェルから判定し直さない。
   */
  | { kind: 'resume'; sessionId: string; bypass: boolean; location?: ClaudeLocation }
  /**
   * 別の会話からフォークして始める (`--resume <from> --fork-session --session-id <id>`)。
   * `sessionId` が無ければフォーク先の ID の発番と保存は呼び出し側の責務
   * (new と同じ)。あれば前回の起動で発番済みなので、同じ ID でフォークし直す。
   */
  | { kind: 'fork'; fromSessionId: string; sessionId?: string; bypass: boolean };

/**
 * planClaudeLaunch が見るタブ情報だけを抜き出した型。
 * Tab 全体に依存させないことで、テストから最小限の入力で呼べるようにしている。
 */
export type ClaudeLaunchTab = Pick<
  Tab,
  | 'launchClaude'
  | 'claudeSessionId'
  | 'claudeSessionCwd'
  | 'claudeSessionDistro'
  | 'claudeSessionLive'
  | 'claudeSeenAt'
  | 'claudeForkFrom'
  | 'bypassPermissions'
  | 'shell'
  | 'cwd'
  | 'args'
>;

/**
 * 手動起動タブの記録を信用してよい上限の経過時間（7 日）。
 *
 * `claudeSeenAt` は racker が最後に「そのセッションが生きている」と観測した時刻。
 * racker がクラッシュすると claudeSessionLive=true のまま残るため、
 * 何ヶ月も後に立ち上げたときに古い会話が一斉に開く事故が起こりうる。
 * セッション側の鮮度 (claudeSessions.SESSION_STALE_MS = 3 日) より緩いのは、
 * こちらは「racker を数日開かなかった」だけで消えてほしくない記録だから。
 */
export const MANUAL_RESUME_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * cwd 整合チェック用に TabForMatch へ詰め替える。
 *
 * `id` はダミーで構わない。cwdMatches は cwd / args / shell しか見ておらず、
 * id は matchSessionsToTabs が結果マップのキーに使うためだけのフィールドだから。
 * planClaudeLaunch に id を要求させると「使わない値を渡させる」ことになるので、
 * 型の都合はここで吸収する。
 */
function tabForCwdCheck(tab: ClaudeLaunchTab): TabForMatch {
  return { id: '', cwd: tab.cwd, args: tab.args, shell: tab.shell };
}

/**
 * 手動起動タブ（launchClaude が true でないタブ）を、どこで復元するか。復元しないなら null。
 *
 * 次のゲートをすべて通ったときだけ場所を返す:
 *
 * 1. **live** — 前回 racker を閉じた時点で claude が動いていたか。
 *    自分で `/exit` していたら次の巡回で false に落ちるので、
 *    「終わらせたタブが勝手に復活する」ことがない。
 * 2. **鮮度** — 記録そのものが古すぎないか（MANUAL_RESUME_MAX_AGE_MS 参照）。
 *    未設定も「いつの観測か分からない」として落とす（安全側）。
 * 3. **場所** — 会話を、claude が動いていた場所で続けられるか。
 *    **`claude --resume <id>` は cwd が違っても失敗せず、前回の会話を新しい
 *    ディレクトリに対して継続する**（実機で確認済み）。別のフォルダで続くと、
 *    その続きで指示したファイル操作が別リポジトリに対して走ってしまう。そこで:
 *    - 記録した階層がタブの階層と一致する（claudeSessions.cwdMatches）なら、タブの場所で再開する
 *      （戻り値は `{}`。場所を移さない）
 *    - 一致しなくても、記録した場所が使える（claudeLocation.claudeLocationFor が
 *      同じ側・パスの形を確かめた）なら、**その場所へ移して**再開する。cd した先で
 *      起動した claude も、claude が動いていたフォルダで会話が続く
 *    - どちらでもなければ復元しない
 *
 * 階層の一致を先に見るのは、同じ場所を指すのに書き方だけ違う記録（大文字小文字、
 * WSL の `--cd ~` とホームの絶対パスなど）で、わざわざ起動引数を書き換えないため。
 * 一致の判定は claudeSessions.cwdMatches を **import して共有する**ので、
 * PTY で確かめられなかったセッションについて「照合では一致とみなしたのに
 * 復元時には不一致」という食い違いが原理的に起きない。
 */
function manualResumeLocation(
  tab: ClaudeLaunchTab,
  opts: { now: number; maxAgeMs?: number },
): { location?: ClaudeLocation } | null {
  if (tab.claudeSessionLive !== true) return null;

  const seenAt = tab.claudeSeenAt;
  const maxAgeMs = opts.maxAgeMs ?? MANUAL_RESUME_MAX_AGE_MS;
  if (seenAt === undefined || opts.now - seenAt > maxAgeMs) return null;

  const rec = { cwd: tab.claudeSessionCwd, distro: tab.claudeSessionDistro };
  if (cwdMatches(tabForCwdCheck(tab), rec)) return {};

  const location = claudeLocationFor(tab, rec);
  return location === null ? null : { location };
}

/** Claude タブ (launchClaude=true) の起動方法。planClaudeLaunch の表の上 3 行。 */
function planClaudeTabLaunch(tab: ClaudeLaunchTab): ClaudeLaunchPlan {
  const bypass = tab.bypassPermissions === true;
  // フォーク先の会話ログが確かめられるまでは、フォークからやり直す
  // (まだ存在しない会話を --resume すると失敗するため。Tab.claudeForkFrom 参照)
  if (isSessionId(tab.claudeForkFrom)) {
    return {
      kind: 'fork',
      fromSessionId: tab.claudeForkFrom,
      sessionId: isSessionId(tab.claudeSessionId) ? tab.claudeSessionId : undefined,
      bypass,
    };
  }
  return isSessionId(tab.claudeSessionId)
    ? { kind: 'resume', sessionId: tab.claudeSessionId, bypass }
    : { kind: 'new' };   // Claude タブは「必ず claude が立つ」ので発番し直す
}

/**
 * 「会話をフォークして新しいタブで開く」のフォーク元にする会話 ID。フォークできなければ null。
 *
 * - いまタブで動いていると確かめられた会話 (claudeLiveSessionId) があればそれ。
 *   Claude タブの claudeSessionId は発番した ID のまま動かないので、claude の中で
 *   `/clear` や `/resume` をしたあとは画面の会話と食い違うため
 * - claude は動いているが、このタブの会話だと言い切れない (null) → フォークさせない。
 *   記録した古い会話から黙って分かれるより、メニューを出さないほうがよい
 * - claude が動いていなければ、記録している会話 (= 次に再開する会話) から分かれる
 *
 * ID はシェルへ渡すので、ここでも UUID の形を確かめる。
 */
export function claudeForkSourceId(
  tab: Pick<Tab, 'claudeLiveSessionId' | 'claudeSessionId'>,
): string | null {
  if (tab.claudeLiveSessionId === null) return null;
  if (isSessionId(tab.claudeLiveSessionId)) return tab.claudeLiveSessionId;
  return isSessionId(tab.claudeSessionId) ? tab.claudeSessionId : null;
}

/** フォーク元の会話と、その会話ログを探す場所。 */
export interface ClaudeForkSource {
  sessionId: string;
  cwd?: string;
  distro?: string;
}

/**
 * タブの会話をフォークできるなら、フォーク元とその会話ログの場所を返す。できなければ null。
 *
 * WSL のタブは distro が分からないとフォークさせない。会話ログを Windows 側で探して
 * 「無い」と誤るうえ、フォークしたタブも巡回で追えず (coveredTabIds)、フォーク待ちが
 * 解けないまま再起動のたびに失敗し続けるため。distro は観測した記録を優先し、
 * 無ければ起動引数の `-d` から取る。
 */
export function claudeForkSource(
  tab: Pick<
    Tab,
    | 'id'
    | 'claudeLiveSessionId'
    | 'claudeSessionId'
    | 'claudeSessionCwd'
    | 'claudeSessionDistro'
    | 'shell'
    | 'cwd'
    | 'args'
  >,
): ClaudeForkSource | null {
  const sessionId = claudeForkSourceId(tab);
  if (sessionId === null) return null;
  const distro = tab.claudeSessionDistro ?? tabDistro(tab);
  if (distro === undefined && isWslShell(tab.shell)) return null;
  return { sessionId, cwd: tab.claudeSessionCwd, distro };
}

/**
 * タブの claude 起動方法を決める。
 *
 * | launchClaude | 条件 | 結果 |
 * |---|---|---|
 * | true | claudeForkFrom あり | fork（会話をフォークしたタブ。ログが確かめられるまで） |
 * | true | claudeSessionId あり | resume（bypass = tab.bypassPermissions）— 従来どおり |
 * | true | ID なし | new — 従来どおり |
 * | それ以外 | ID なし | none |
 * | それ以外 | claudeSessionLive !== true | none（自分で /exit した） |
 * | それ以外 | claudeSeenAt が maxAgeMs 超 / 未設定 | none |
 * | それ以外 | 記録した階層と一致 | resume（bypass = false。タブの場所で） |
 * | それ以外 | 階層は違うが、記録した場所が使える | resume（bypass = false。location = 記録した場所） |
 * | それ以外 | 階層が違い、記録した場所も使えない | none |
 *
 * 手動タブの resume に bypass を付けないのは、ユーザーが
 * `claude --dangerously-skip-permissions` と打っていたかどうかが
 * セッションファイルに一切残らないため。**推測で権限を緩めない**方針を優先した
 * （安全側だが、常用していた人には挙動差になる。README に明記している）。
 *
 * 時刻は引数で受け取る（内部で Date.now() を呼ばない）。
 */
export function planClaudeLaunch(
  tab: ClaudeLaunchTab,
  opts: { now: number; maxAgeMs?: number },
): ClaudeLaunchPlan {
  // launchClaude=true の Claude タブは従来どおり。手動タブ向けのゲート
  // (live / 鮮度 / 場所) は一切適用せず、場所も移さない (racker がタブの場所で
  // 起動した claude なので、ずれる正当な理由がない。記録したフォルダが消えていても
  // 新しい会話へ倒れて会話を失わない)。ID は racker 自身が発番したもので
  // 取り違えようがなく、ユーザーは「このタブは claude で開く」と明示しているため。
  // ID の形は **resume を組み立てる直前にもう一度**確かめる（claudeSessions の
  // 入口でも捨てているが、ここは「シェルへ渡す最後の関門」なので二重に守る）。
  // 永続化済みの古い値や、将来 ID の入手経路が増えたときに素通しさせないため。
  if (tab.launchClaude === true) return planClaudeTabLaunch(tab);

  // ここから下は手動起動タブ。ID が無ければそもそも再開する会話が無いので、
  // **`new` には決して倒さない**（自動起動 OFF のタブで勝手に claude が立ち上がる）。
  const sessionId = tab.claudeSessionId;
  if (!isSessionId(sessionId)) return { kind: 'none' };
  const where = manualResumeLocation(tab, opts);
  if (where === null) return { kind: 'none' };
  // 場所を移さないときは location をキーごと入れない (`{ location: undefined }` にしない)
  return { kind: 'resume', sessionId, bypass: false, ...where };
}
