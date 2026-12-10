import type { Tab } from '../types';
import { distroMatches } from './claudeSessions';
import { isWslShell } from './profileTemplates';

/**
 * 記録した「claude が動いていた場所」を、タブの起動先として使うための純関数群。
 *
 * 手動で起動した claude は、タブを開いた場所から cd した先で動いていることがある。
 * 再起動時にタブの場所で `--resume` すると、claude は失敗せずに**前回の会話を
 * 別のフォルダに対して続けてしまう**（実機で確認済み）。そこで、claude が動いていた
 * 場所そのもので再開する。ただし記録は claude が書いたセッションファイル由来なので、
 * spawn 先に使う前に「同じ側か」「パスの形が正しいか」をここで必ず確かめる。
 */

/** 場所を判定するのに見るタブ情報だけ。Tab 全体に依存させない。 */
export type ClaudeLocationTab = Pick<Tab, 'shell' | 'args' | 'cwd'>;

/** 記録した claude の場所（Tab.claudeSessionCwd / claudeSessionDistro に当たる）。 */
export interface ClaudeLocationRecord {
  cwd?: string;
  distro?: string;
}

/**
 * タブの起動先として使える場所。
 * - windows: spawn の cwd に入れる Windows パス
 * - wsl: wsl.exe の `--cd` に渡す Linux パス（spawn の cwd には入れない）
 */
export type ClaudeLocation =
  | { kind: 'windows'; cwd: string }
  | { kind: 'wsl'; dir: string };

/** ドライブ文字から始まる絶対パス（`C:\...` / `C:/...`）。相対パスや UNC は使わない。 */
const WINDOWS_ABSOLUTE = /^[A-Za-z]:[\\/]/;

/**
 * 制御文字（C0・DEL・C1）。改行などを含むパスはまともな記録ではないので使わない。
 * WSL 側では `--cd` の値として wsl.exe に渡るため、壊れた値を素通しさせない。
 */
const CONTROL_CHARS = /\p{Cc}/u;

/**
 * 記録した場所を、このタブの起動先として使えるか判定する。使えなければ null。
 *
 * - **同じ側か**: claudeSessions.distroMatches を使い回す。照合と同じ述語なので、
 *   「照合ではこのタブの会話とみなしたのに、別の distro で再開する」ことが起きない
 * - **パスの形**: WSL タブは `/` 始まりの Linux パス、それ以外はドライブ文字始まりの
 *   Windows パスだけを通す。Linux パスを Windows の spawn の cwd に入れると、
 *   存在しないフォルダとして spawn に失敗し crashed になるため
 */
export function claudeLocationFor(
  tab: ClaudeLocationTab,
  rec: ClaudeLocationRecord,
): ClaudeLocation | null {
  const path = rec.cwd;
  // 型で判定するのは、Rust の None が null として紛れ込んでも落ちないようにするため
  if (typeof path !== 'string' || CONTROL_CHARS.test(path)) return null;
  if (!distroMatches(tab, rec)) return null;

  if (isWslShell(tab.shell)) {
    return path.startsWith('/') ? { kind: 'wsl', dir: path } : null;
  }
  return WINDOWS_ABSOLUTE.test(path) ? { kind: 'windows', cwd: path } : null;
}

/**
 * wsl.exe の引数の `--cd` を dir に差し替える。無ければ足す。元の配列は変更しない。
 *
 * `--`（明示コマンド）より後ろはユーザーのコマンドの引数なので触らない。
 * `--cd` が無いときに `--` の後ろへ足すとコマンドの引数になってしまうので、`--` の前に置く。
 */
export function withWslCd(args: readonly string[] | undefined, dir: string): string[] {
  const out = [...(args ?? [])];
  const sep = out.indexOf('--');
  const limit = sep === -1 ? out.length : sep;
  let replaced = false;
  for (let i = 0; i + 1 < limit; i++) {
    if (out[i] === '--cd') {
      out[i + 1] = dir;
      replaced = true;
      i++;   // 値は読み飛ばす（値がたまたま `--cd` でも次のオプションとみなさない）
    }
  }
  if (!replaced) out.splice(limit, 0, '--cd', dir);
  return out;
}

/**
 * 場所に合わせて、spawn で差し替える値だけを返す。
 *
 * - Windows: cwd だけを差し替える
 * - WSL: args の `--cd` だけを差し替える。**cwd は必ず undefined のまま**
 *   （Linux パスを spawn の cwd に入れると、Windows 側で存在しないフォルダとして失敗する）
 * - null（場所を使えない・移さない）: 何も差し替えない（`{}`）。claudeLocationFor の
 *   結果をそのまま渡せるようにしている
 *
 * タブに永続化している cwd / args は書き換えない。呼び出し側はその回の起動
 * （またはフォークで作る新しいタブ）にだけ使う。
 */
export function relocatedSpawn(
  tab: Pick<Tab, 'args'>,
  loc: ClaudeLocation | null,
): { cwd?: string; args?: string[] } {
  if (loc === null) return {};
  return loc.kind === 'windows' ? { cwd: loc.cwd } : { args: withWslCd(tab.args, loc.dir) };
}
