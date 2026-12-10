/**
 * タブの状態。
 * - 'spawning': PTY spawn 中（Rust 側の pty_spawn 呼び出し中）
 * - 'live': PTY が起動済みで通常動作中。このとき ptyId が設定される
 * - 'crashed': PTY が異常終了、または spawn に失敗した状態
 *
 * 'sleeping' は Phase 3 で追加予定（スクロールバック消失 UX の検討後）
 */
export type TabStatus = 'spawning' | 'live' | 'crashed';

/**
 * Claude タブで動作しているエージェントの意味的な状態。
 * TabStatus（PTY のライフサイクル）とは独立した軸で、launchClaude=true のタブにのみ設定される。
 *
 * - 'idle':    入力待ち。エージェントは何もしていない
 * - 'working': 実行中（画面に "esc to interrupt" が出ている、または出力が継続中）
 * - 'blocked': 権限確認 / 質問プロンプトでユーザーの応答を待っている（最優先で通知すべき状態）
 * - 'done':    処理が完了して BEL が鳴った。ユーザーがタブを見るまで保持される
 *
 * 判定は src/lib/agentState.ts の classifyAgentState が単独で担う（"one status authority"）。
 * ランタイム状態のため persist 対象外。
 */
export type AgentState = 'idle' | 'working' | 'blocked' | 'done';

/**
 * サイドバー表示で「どの状態を優先して見せるか」の序列。数値が大きいほど優先。
 * グループヘッダに配下タブの代表状態を出すときや、同時成立時の勝敗判定に使う。
 * blocked（ユーザーの応答待ち = 止まっている）を最優先に置く。
 */
export const AGENT_STATE_PRIORITY: Record<AgentState, number> = {
  blocked: 3,
  working: 2,
  done: 1,
  idle: 0,
};

/** ステータスドットの tooltip / aria-label に使う表示名。 */
export const AGENT_STATE_LABEL: Record<AgentState, string> = {
  blocked: '応答待ち',
  working: '実行中',
  done: '完了',
  idle: '待機中',
};

/**
 * 「まだ見ていない完了」(`done`) を作るための状態遷移ルール。
 *
 * Claude が申告する状態には `done` が存在しない（処理が終わると `idle` に戻るだけ）。
 * そこで **working から idle への遷移**を完了とみなして `done` に読み替える。
 *
 * - idle 以外はそのまま通す
 * - idle に落ちたとき:
 *   - アクティブタブなら idle（見えているので通知の意味がない）
 *   - 直前が working なら **done**（処理が完了した）
 *   - すでに done ならそのまま **done を維持**（見るまで消さない）
 *   - それ以外は idle
 *
 * blocked からの idle 遷移を done にしないのは、ダイアログのキャンセル等で
 * 「何も完了していないのに完了と表示される」ことを避けるため。
 *
 * セッションファイル経由 (claudeSessions.ts) と OSC 経由 (tabStatusOsc.ts) の
 * どちらの入力に対しても同じ規則を適用するため、ここに集約している。
 */
export function applyIdleTransition(
  prev: AgentState | undefined,
  next: AgentState,
  isActive: boolean,
): AgentState {
  if (next !== 'idle') return next;
  if (isActive) return 'idle';
  if (prev === 'done') return 'done';
  if (prev === 'working') return 'done';
  return 'idle';
}

/**
 * タブ集合の代表となるエージェント状態を返す（優先度が最も高いもの）。
 * グループヘッダに配下タブの状態をまとめて出すために使う。
 *
 * 該当する状態がひとつもない（全タブが未検出）場合は undefined を返す。
 * 'idle' しかない場合は 'idle' を返すので、呼び出し側で表示要否を判断すること。
 */
export function dominantAgentState(states: (AgentState | undefined)[]): AgentState | undefined {
  let best: AgentState | undefined;
  for (const s of states) {
    if (!s) continue;
    if (best === undefined || AGENT_STATE_PRIORITY[s] > AGENT_STATE_PRIORITY[best]) {
      best = s;
    }
  }
  return best;
}

export interface Tab {
  id: string;
  groupId: string;
  /**
   * ユーザーが手動編集したタイトル。優先表示。
   * Phase 4 P-A で title を userTitle / oscTitle に分離。
   * undefined の場合は oscTitle → デフォルト値 ('Terminal') の順にフォールバックする。
   */
  userTitle?: string;
  /**
   * shell が OSC タイトルシーケンスで送ってきたタイトル。
   * userTitle が undefined のときに表示される。永続化対象外 (起動時に再取得)。
   */
  oscTitle?: string;
  /** 未指定の場合は Rust 側のデフォルトシェル（nu）を使用 */
  shell?: string;
  /** 未指定の場合は Rust 側の home_dir を使用 */
  cwd?: string;
  /**
   * shell 起動時の引数配列。空配列 / undefined は引数なし。
   * Rust 側 CommandBuilder.arg() で argv に追加される（シェル injection なし、プロセス API レベル）。
   */
  args?: string[];
  env?: Record<string, string>;
  status: TabStatus;
  /**
   * Rust 側 PtyManager の session key。
   * status が 'live' の場合のみ設定される。
   * Tab ID（Frontend 発行）とは意図的に別物にしている。
   * Phase 3 の sleep/wake でタブ ID を保ちつつ PTY だけ付け替えるための設計。
   *
   * claude の照合（claudeSessions.matchSessionsToTabs のステージ 0）にも使う。
   * Rust が PTY に環境変数 RACKER_PTY_ID として渡し、claude のプロセスがどの PTY から
   * 起動されたかを突き止めてセッションに ptyId として返すので、これと一致すれば
   * cd した先で起動した claude も、このタブのものだと確定できる。
   */
  ptyId?: string;
  /**
   * いまの PTY が起動した時刻 (ms)。status が 'live' の間だけ設定される。
   * ランタイム状態のため persist 対象外。
   *
   * 「このタブの中であとから立ち上げ直された claude か」を見分けるのに使う
   * (claudeSessions.relaunchedSessionCandidates 参照)。タブを開く前から別の場所で
   * 動いていた claude を、このタブの会話と取り違えないための手掛かり。
   */
  liveSince?: number;
  /**
   * Claude タブのエージェント状態。launchClaude=true のタブにのみ設定される。
   * ランタイム状態のため persist 対象外（再起動直後は undefined = 未検出）。
   *
   * アクティブタブには 'blocked' / 'done' を設定しない（即見えているため）。
   * 'done' はタブをアクティブ化した時点でクリアされる。
   */
  agentState?: AgentState;
  /**
   * agentState が Claude Code のセッションファイル由来かどうか。
   *
   * true のあいだは、画面出力のパターン判定 (agentState.ts) による更新を無視する。
   * Claude 自身が申告した status のほうが確実なので、推測で上書きさせない。
   * セッションが見つからなくなったら false に戻り、画面判定へフォールバックする。
   *
   * ランタイム状態のため persist 対象外。
   */
  agentStateFromSession?: boolean;
  /**
   * Claude が応答待ち (status = 'waiting') のときの理由。
   * 'input needed' / 'dialog open' / 'sandbox request' 等。tooltip に出す。
   * ランタイム状態のため persist 対象外。
   */
  waitingFor?: string;
  /**
   * 直近に観測した Claude の生の status ('busy' | 'shell' | 'idle' | 'waiting')。
   * working に統合した 'shell' を tooltip で区別するために保持する。
   * ランタイム状態のため persist 対象外。
   */
  claudeStatus?: string;
  /**
   * 作業ディレクトリのブランチに対応する GitHub PR の情報。
   *
   * 「Claude に作らせた PR がマージされたか」をタブを見るだけで分かるようにする。
   * `git` / `gh` が使えない環境や WSL タブでは設定されない。
   * ランタイム状態のため persist 対象外（起動のたびに引き直す）。
   */
  prNumber?: number;
  /** 'OPEN' | 'MERGED' | 'CLOSED' */
  prState?: string;
  prUrl?: string;
  prIsDraft?: boolean;
  /** PR を引いたときのブランチ名。tooltip に出す */
  prBranch?: string;
  /**
   * true のとき、このタブは spawn 時に Claude Code を自動起動する「Claude タブ」。
   * お気に入りの launchClaude フラグから createTab/spawnFavorite 経由で引き継ぐ。永続化対象。
   *
   * false / 未設定でも「手動で `claude` と打ったタブ」は追跡され、
   * 終了時に claude が動いていれば再起動時に resume される（claudeSessionLive 参照）。
   * このフラグはあくまで「spawn した瞬間に racker が claude を起動するか」を表す。
   */
  launchClaude?: boolean;
  /**
   * このタブに結びついた claude セッションの UUID。
   *
   * - launchClaude=true のタブ: 初回 spawn 時に crypto.randomUUID() で発番して
   *   `claude --session-id <id>` で起動し、以降（再起動復元・PTY recycle）は
   *   `claude --resume <id>` で同一セッションを再開する
   * - 手動起動タブ: セッションファイルの巡回で検出した ID を採用する
   *   （applyClaudeSessions。ただし復元の根拠にしてよいと判断できたタブに限る）
   *
   * 永続化対象。**ID を持つこと自体は resume の十分条件ではない**
   * （手動起動タブでは claudeSessionLive / claudeSeenAt / claudeSessionCwd も見る）。
   */
  claudeSessionId?: string;
  /**
   * 観測したセッションが申告していた作業ディレクトリ。
   * Windows 側は `C:\...`、WSL 側は `/home/...` 形式。永続化対象。
   *
   * ⚠️ **spawn 先に使うのは、手動起動タブの再開とフォークだけ。しかも必ず
   * claudeLocation.claudeLocationFor で「タブと同じ側か」「パスの形が正しいか」を
   * 確かめてから使う**（WSL なら `--cd` の値、Windows なら spawn の cwd）。
   * `claude --resume <id>` は cwd が違っても失敗せず「前回の会話を新しい
   * ディレクトリに対して」継続してしまうため、cd した先で動いていた会話は、
   * タブの場所ではなく claude が動いていたこの場所で続ける必要がある。
   * Claude タブ（launchClaude）は racker がタブの場所で起動するので使わない。
   *
   * tab.cwd と分けているのは、resolve_cwd (src-tauri/src/pty.rs) が存在検証をせずに
   * PathBuf 化して CommandBuilder へ渡すため。WSL の Linux パスを tab.cwd 系に
   * 混ぜると Windows 側の spawn が失敗して crashed になる。フィールドを分け、
   * spawn 先にする経路を claudeLocationFor に限ることで、この事故を構造的に防いでいる。
   */
  claudeSessionCwd?: string;
  /**
   * セッションを見つけた WSL distro 名。undefined = Windows 側。永続化対象。
   * 同じ Linux パス (`/home/me/dev` 等) を持つ別 distro のタブへ
   * 誤って resume するのを防ぐために記録する。
   */
  claudeSessionDistro?: string;
  /**
   * 直近の巡回でそのセッションが生きていたか。永続化対象。
   *
   * **「racker を閉じた時点で claude が動いていたか」= 自動 resume してよいかの
   * 唯一の意思表示**。ユーザーが自分で `/exit` すると次の巡回で false に落ちるため、
   * 「自分で終わらせたタブが再起動で勝手に復活する」ことがない。
   * false になっても claudeSessionId は残す（1 tick の読み取り失敗で
   * 会話へ戻れなくなるのを防ぐ）。
   */
  claudeSessionLive?: boolean;
  /**
   * 最後に生存を観測した epoch ms。永続化対象。
   * 記録そのものの鮮度判定に使う（racker がクラッシュして
   * claudeSessionLive=true のまま何ヶ月も放置されたケースの保険）。
   */
  claudeSeenAt?: number;
  /**
   * 「Claude セッションの記録を消す」で切り離したセッションの ID。
   *
   * 記録を消すだけでは、同じフォルダでその claude が動き続けているかぎり
   * 次の巡回（2 秒後）で同じセッションを採り直してしまい、掴み間違いを
   * やり直す導線にならない。この ID のセッションだけを採用対象から外す。
   * 別のセッションを採用した時点で自然に解除されるので、「もう二度と
   * 追跡しない」という意味にはならない。
   *
   * **ランタイム状態のため persist 対象外**（アプリを再起動したら、
   * そのとき動いているセッションを素直に見ればよい）。
   */
  claudeSessionOptOutId?: string;
  /**
   * いまこのタブで動いていると確かめられた claude セッションの ID。
   *
   * Claude タブ (launchClaude=true) の claudeSessionId は racker が発番した ID のまま
   * 動かないため、claude の中で `/clear` や `/resume` をして会話が切り替わっても
   * 追従しない。「会話をフォークする」は**画面に出ている会話**から分かれたいので、
   * 巡回で採用してよいと判断できた (applyClaudeSessions の adoptable) セッションの ID を
   * ここに持つ。
   *
   * - 文字列: このタブで動いている会話。ID が記録と一致したか、採用してよい組で
   *   かつタブを開いたあとに始まった claude のときだけ (外部の claude を掴まない)
   * - null: claude は照合されているが、このタブの会話だと言い切れない
   *   (同じフォルダに claude やタブが複数ある・タブより前から動いていた)。
   *   **このあいだはフォークさせない** (記録した古い会話から黙って分かれないため)
   * - undefined: claude が動いていない
   *
   * **ランタイム状態のため persist 対象外**。
   */
  claudeLiveSessionId?: string | null;
  /**
   * 「会話をフォークして新しいタブで開く」で作ったタブの、フォーク元の会話 ID。
   *
   * 値があるあいだは、起動時に `claude --resume <これ> --fork-session --session-id
   * <claudeSessionId>` でフォークし直す。フォーク先の会話ログが作られたと確かめられたら
   * 消し (confirmClaudeFork)、以後は claudeSessionId を普通に `--resume` する。
   * ログが作られる前 (フォーク直後に何も送らないうち) に再起動しても、
   * 存在しない会話を `--resume` して失敗しないようにするため。永続化対象。
   */
  claudeForkFrom?: string;
  /**
   * true のとき、Claude 自動起動コマンドに `--dangerously-skip-permissions` を付与し、
   * 権限プロンプトをバイパスして起動する。launchClaude=true のタブにのみ意味を持つ。永続化対象。
   * セキュリティ上の影響が大きいため、お気に入りごとの明示 opt-in (既定 false)。
   */
  bypassPermissions?: boolean;
  /**
   * このタブのターミナル部分だけに使うテーマ ID。undefined はアプリの設定 (Settings.theme) に従う。
   * お気に入りの themeId を spawn 時にコピーする。効くのは xterm の配色と
   * `.terminal-pane` の背景だけで、画面の枠はアプリのテーマのまま。永続化対象。
   */
  themeId?: string;
}

/**
 * タブの表示タイトルを返すヘルパー。
 * userTitle → oscTitle → defaultTitle の順にフォールバックする。
 *
 * @param tab - 表示対象の Tab
 * @param defaultTitle - userTitle も oscTitle も未設定のときのデフォルト値
 */
export function getTabDisplayTitle(tab: Tab, defaultTitle = 'Terminal'): string {
  return tab.userTitle ?? tab.oscTitle ?? defaultTitle;
}

/**
 * D&D でドラッグしている対象の種別。
 *
 * dndResolve.ts が re-export しているため、利用側は従来どおり
 * `from '../lib/dndResolve'` で参照できる。ここに定義があるのは、
 * AppState がドラッグ中の種別を保持する必要があるため
 * (types → lib への import は循環になる)。
 */
export const DRAG_KIND = {
  TAB: 'tab',
  GROUP: 'group',
  FAVORITE: 'favorite',
} as const;

export type DragKind = typeof DRAG_KIND[keyof typeof DRAG_KIND];

export interface Group {
  id: string;
  title: string;
  /**
   * 折りたたみ状態。
   *
   * 横タブバー導入によりサイドバーはグループ 1 行のみを描画するようになり、
   * UI からは参照されなくなった。永続化データとの互換のためフィールドは残す
   * (将来グループを入れ子にする場合に再び使う想定)。
   */
  collapsed: boolean;
  /**
   * このグループに属するタブ ID の配列（順序保持）。
   * 不変条件: 同一 tabId は複数 Group.tabIds に含まれない。
   * moveTabToGroup / removeTab 実装時は、移動元グループから tabIds を
   * 除去することを忘れないこと。
   */
  tabIds: string[];
}

/** エクスプローラーの「クイックアクセス」に並ぶフォルダ 1 件。 */
export interface QuickAccessFolder {
  /** エクスプローラーに出ている表示名。 */
  name: string;
  /** Windows パス (WSL のフォルダは `\\wsl.localhost\<distro>\...`)。 */
  path: string;
}

export interface Favorite {
  id: string;
  title: string;
  shell?: string;
  cwd?: string;
  /**
   * shell 起動時の引数配列。空配列 / undefined は引数なし。
   * Rust 側 CommandBuilder.arg() で argv に追加される（シェル injection なし、プロセス API レベル）。
   */
  args?: string[];
  env?: Record<string, string>;
  /** spawn されるタブのデフォルト名テンプレート */
  defaultTabTitle?: string;
  /**
   * true のとき、このお気に入りから開いたタブを「Claude タブ」にする。
   * タブ spawn 時に Claude Code を自動起動し、再起動復元時は前回セッションを resume する。
   */
  launchClaude?: boolean;
  /**
   * true のとき、Claude 自動起動に `--dangerously-skip-permissions` を付ける（権限バイパス）。
   * launchClaude=true のときのみ有効。既定 false。
   */
  bypassPermissions?: boolean;
  /**
   * このお気に入りから開いたタブのターミナル配色（テーマ ID）。
   * undefined はアプリの設定に従う。spawn 時に Tab.themeId へコピーするので、
   * 後から編集しても開いているタブには反映されない（shell / env と同じ扱い）。
   */
  themeId?: string;
}

/**
 * アプリケーション設定。
 * Phase 2 ではハードコードした初期値を持つのみ。
 * Phase 4 P-B-2 で Settings UI と透明度設定を追加。
 */
export interface Settings {
  shell?: string;
  /**
   * アプリ全体のテーマ ID。組み込みは `tokyo-night` などの固定値、
   * themes フォルダの自作テーマは `user:<ファイル名の stem>`。既定は `'tokyo-night'`。
   * 見つからない ID（ファイルを消したなど）は表示上 Tokyo Night にフォールバックするが、
   * 値そのものは書き換えない（ファイルを戻せば元のテーマに戻る）。
   */
  theme: string;
  fontFamily: string;
  fontSize: number;
  scrollback: number;
  /**
   * 背景透明度 (0.7 〜 1.0)。frameless window 時のみ有効。
   * Phase 4 P-B-2 で追加。
   */
  transparency?: number;  // default: 1.0 (不透明)
  /**
   * 既定として使うお気に入り ID。エクスプローラーの「Racker Terminal で開く」で、
   * このお気に入りの設定を引き継いで指定フォルダを開く (spawnAtPath)。
   * 未設定 or 該当 favorite が存在しない場合は plain タブを開く。
   * Phase 4 P-H で追加。
   */
  defaultFavoriteId?: string;
  /**
   * Claude タブが応答待ち / 完了になったときにデスクトップ通知を出すか。
   *
   * 未設定 (undefined) は **有効**として扱う。サイドバーの表示は racker の
   * ウィンドウを見ていないと気付けないため、既定では通知する。
   * 通知は侵襲的なので、明示的に false にして切れるようにしている。
   */
  notificationsEnabled?: boolean;
  /**
   * 画面下部のステータスバー（Claude のモデル / effort / コンテキスト量 / 利用量）を出すか。
   *
   * 未設定 (undefined) は **有効**として扱う。1 行ぶんの高さしか使わず、
   * Claude タブ以外では利用量だけの控えめな表示になるため、既定で出す。
   */
  statusBarEnabled?: boolean;
  /**
   * 左サイドバーを隠しているか。
   *
   * 未設定 (undefined) は **表示**として扱う。ウィンドウを画面の半分などで使うときに
   * ターミナルの幅を稼ぐためのもので、タイトルバー左端のボタンか Ctrl+Shift+B で切り替える。
   */
  sidebarHidden?: boolean;
  /**
   * 端末の描画に GPU (WebGL) を使うか。
   *
   * 未設定 (undefined) は **有効**として扱う。GPU 描画は速いが、xterm の WebGL
   * renderer はグリフを 1 枚のテクスチャ (TextureAtlas) に焼いて使い回す作りで、
   * このアトラスが壊れると**文字が空白になったり別の字に化けたりする**。
   * 長時間・多タブ・CJK で使うと踏みやすい。化けているのは描画だけで文字データは
   * 無事なので、これを切ると直る（描画は DOM renderer にフォールバックする）。
   *
   * 透明度 < 1.0 のときは WebGL が alpha を尊重しないため、この設定に関わらず
   * GPU 描画は無効になる。
   */
  gpuAcceleration?: boolean;
  /**
   * 背景付きのテーマで、背景を動かすか。
   *
   * 未設定 (undefined) は **動かす**として扱う。false のときは背景のアニメーションを
   * その場で止める（オンに戻すと止めた位置から続きを動かす）。
   * OS の「アニメーションを減らす」設定がオンのときは、これに関わらず SVG 内の指定で止まる。
   */
  backdropMotion?: boolean;
  /**
   * クリックしても claude を起動しないクイックアクセスのフォルダ（パスの一覧）。
   *
   * クイックアクセスは既定で claude を起動するので、例外だけを持つ。未設定は空扱い。
   * 一覧そのものはエクスプローラー側の持ち物なので、設定はパスで紐づける
   * （ピン留めを外して付け直しても設定が残る）。パスの比較は大文字小文字を区別しない。
   */
  quickAccessShellOnlyPaths?: string[];
  /**
   * claude を権限バイパス（`--dangerously-skip-permissions`）付きで起動するクイックアクセスの
   * フォルダ（パスの一覧）。
   *
   * 既定は付けないので、付けるフォルダだけを持つ。未設定は空扱い。パスでの紐づけと
   * 比較の仕方は quickAccessShellOnlyPaths と同じ。claude を起動しないフォルダでは使わない
   * （載っていても、シェルだけを開く設定が優先する）。
   */
  quickAccessBypassPaths?: string[];
}

/**
 * 自動更新機能の状態フェーズ (Chrome 風バックグラウンド DL フロー)。
 * idle: 未チェック / 更新なし / リセット後
 * checking: check() 実行中
 * downloading: バックグラウンド DL 中（UI には出ない）
 * ready: DL 完了、再起動待ち（バッジ表示対象）
 * installing: 再起動 + インストール中
 * error: エラー発生 (リトライ可能)
 */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

/**
 * 自動更新で取得した新バージョン情報。
 * Update ハンドル (_handle) は state には含まず、モジュールスコープに保持する。
 */
export interface UpdateInfo {
  version: string;        // 新バージョン
  currentVersion: string; // 現在のバージョン
  notes: string;          // リリースノート (空文字列の可能性あり)
  date?: string;          // RFC3339 (manifest の pub_date)
}

/**
 * 更新の適用を試みたのに、バージョンが変わらないまま起動してきたときの情報。
 *
 * Windows ではインストーラの起動失敗がアプリ側に一切返らないため、
 * 「適用したつもりが何も起きていない」状態を検知する唯一の手段になる
 * (lib/updater.ts の takeFailedUpdateAttempt を参照)。
 */
export interface UpdateInstallFailure {
  /** 適用しようとしたバージョン */
  version: string;
  /** 実際に起動しているバージョン */
  currentVersion: string;
}

/**
 * 閉じたタブの復元用情報。
 * id / status / ptyId / oscTitle は復元時に新規生成・初期化されるため保存しない。
 */
export interface ClosedTab {
  groupId: string;
  userTitle?: string;
  shell?: string;
  cwd?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Claude タブ属性を復元するため保存する。 */
  launchClaude?: boolean;
  /** 閉じる前の claude セッション ID。再オープン時に同一セッションを resume するため保存する。 */
  claudeSessionId?: string;
  /**
   * 閉じる前の claude 復帰情報。Ctrl+Shift+T で戻したタブが
   * 「閉じる前とまったく同じ判断」で resume されるよう、ID と対称に往復させる。
   */
  claudeSessionCwd?: string;
  claudeSessionDistro?: string;
  claudeSessionLive?: boolean;
  claudeSeenAt?: number;
  /** フォーク待ちのタブを閉じて戻したときも、フォークし直せるよう保存する。 */
  claudeForkFrom?: string;
  /** 権限バイパス (--dangerously-skip-permissions) フラグを復元するため保存する。 */
  bypassPermissions?: boolean;
  /** ターミナル配色の上書き (Tab.themeId) を復元するため保存する。 */
  themeId?: string;
}

/**
 * アプリケーション全体の状態型（Zustand store の型）。
 * アクション（createTab / removeTab / setActiveTab 等）は Unit A1 / D+E で追加予定。
 * 本 Unit では型のみを定義する。
 *
 * Phase 4 A1 永続化 partialize 方針:
 * - Persist OFF（ランタイム状態）: activeTabId, lastActiveTabByGroup, editingId, tabs[*].status, tabs[*].ptyId, tabs[*].oscTitle, tabs[*].agentState, wslDistros
 * - Persist ON（復元対象）: groups, tabs[*].{id, groupId, userTitle, shell, cwd, args, env, launchClaude, claudeSessionId, claudeSessionCwd, claudeSessionDistro, claudeSessionLive, claudeSeenAt, claudeForkFrom, bypassPermissions, themeId}, favorites, settings, activeGroupId
 */
export interface AppState {
  /** グループの表示順序を保持する配列 */
  groups: Group[];
  tabs: Record<string, Tab>;
  favorites: Favorite[];
  activeTabId: string | null;
  /**
   * サイドバーで選択中のグループ。横タブバーはこのグループのタブを並べる。
   *
   * activeTabId から導出せず独立して持つ理由: タブが 1 つもないグループを
   * 選択している状態を表現する必要があるため (新規グループ作成直後など)。
   * activeTabId が変わるときは常にこちらも同期する (syncGroupSelection)。
   *
   * 新規タブの行き先もこの値で決まる (resolveTabGroup)。再起動で選択が
   * 別のグループへ移ると、そのままタブを開いたときに意図しないグループへ
   * タブが入るため、これだけは persist 対象にしている。
   */
  activeGroupId: string | null;
  /**
   * グループごとに「最後にアクティブだったタブ」を覚えておく辞書。
   * グループを切り替えて戻ってきたとき、先頭タブではなく直前に見ていた
   * タブへ復帰させるために使う。
   *
   * 削除済みタブの ID が残ることがあるため、参照側で存在を確認すること
   * (掃除しないのは、タブ削除のたびに全グループを走査する方が高コストなため)。
   * ランタイム状態のため persist 対象外。
   */
  lastActiveTabByGroup: Record<string, string>;
  /**
   * 現在インライン編集中の ID（tabId または groupId）。
   * 右クリック「リネーム」と InlineEdit のダブルクリックで共有される。
   * 同時に複数の編集を許可しないために単一の ID で管理する。
   */
  editingId: string | null;
  settings: Settings;
  /** インストール済 WSL distro 一覧。App 起動時に Rust 側から取得し、persist 対象外。
   *  Phase 4 P-K で追加。 */
  wslDistros: string[];
  /** エクスプローラーのクイックアクセスのフォルダ。起動時に Rust 側から取得し、persist 対象外。 */
  quickAccess: QuickAccessFolder[];

  // --- Claude の実行情報スライス (persist 対象外) ---

  // --- closedTabs スタック (persist 対象外) ---
  /**
   * 閉じたタブの復元用スタック。最大 10 個。再起動でクリアされる。
   * Ctrl+Shift+T で最新の閉じたタブを復元する。
   */
  closedTabs: ClosedTab[];
}
