//! Claude Code のセッション情報を読み取る Tauri command。
//!
//! Claude Code は起動中のセッションごとに `~/.claude/sessions/<pid>.json` を書き出し、
//! セッション ID・作業ディレクトリ・実行状態をリアルタイムで更新している。
//! racker はこれを読むことで、
//!
//! 1. ユーザーが自分で `claude` と打って起動したタブの **セッション ID を特定**し、
//!    再起動後に `--resume` の対象にできる
//! 2. エージェントの状態を、画面出力の文字列パターンではなく
//!    **Claude 自身が申告した status** から判定できる
//!
//! ⚠️ このファイル形式は公式にドキュメント化された API ではなく内部実装である。
//! 形式が変わっても racker が壊れないよう、以下を徹底する:
//! - すべてのフィールドを `Option` にして、欠けていても読み飛ばす
//! - 壊れた JSON は握り潰し、他のセッションの読み取りを止めない
//! - 読めなかった場合は空 vec を返し、呼び出し側は従来の画面判定にフォールバックする

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::claude_owner;
use crate::pty::PtyManager;

/// Claude Code が `~/.claude/sessions/<pid>.json` に書き出すセッション情報。
///
/// `status` の値は Claude Code の実装上 `"busy"` / `"shell"` / `"idle"` / `"waiting"` の
/// 4 種類。ただし将来増えても壊れないよう、ここでは検証せず文字列のまま渡す
/// (解釈はフロント側の `claudeSessions.ts` が行う)。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeSession {
    pub pid: Option<u32>,
    pub session_id: Option<String>,
    /// 作業ディレクトリ。Windows 側は `C:\...`、WSL 側は `/home/...` 形式。
    pub cwd: Option<String>,
    /// `"busy"` / `"shell"` / `"idle"` / `"waiting"`
    pub status: Option<String>,
    /// `status == "waiting"` のときの理由 (`"input needed"` 等)。tooltip に出す。
    pub waiting_for: Option<String>,
    pub started_at: Option<i64>,
    pub updated_at: Option<i64>,
    /// セッション名。racker が `-n` を付けて起動したタブではその名前が入る。
    pub name: Option<String>,
    /// Claude Code のバージョン。形式変更を検知したいときの手がかりとして返す。
    pub version: Option<String>,
    /// `"interactive"` など、claude の起動のされ方。
    /// claude の中から起動した `claude -p` などを、タブの会話と取り違えないために使う。
    ///
    /// 補助的な欄なので、文字列以外で書かれていたら `None` に倒す
    /// (1 つの欄のせいでセッションごと失わない)。
    #[serde(default, deserialize_with = "deserialize_kind")]
    pub kind: Option<String>,

    /// claude のプロセスの開始時刻。Windows は FILETIME の 10 進数、
    /// Linux は `/proc/<pid>/stat` の 22 欄目 (starttime)。
    ///
    /// pid の使い回しを見分けるために Rust の中だけで使う (claude_owner.rs)。
    /// 文字列で書かれることも数値で書かれることもあるので両方受け、読めない値は
    /// `None` に倒す (1 つの欄のせいでセッションごと失わない)。
    #[serde(default, skip_serializing, deserialize_with = "deserialize_proc_start")]
    pub proc_start: Option<u64>,

    /// どこで見つけたセッションか。Windows 側は `None`、WSL 側は distro 名。
    ///
    /// **このフィールドだけは racker が付与する** (Claude は書かない)。
    /// cwd を Windows パスとして解釈するか Linux パスとして解釈するかの判別に使う。
    #[serde(default)]
    pub distro: Option<String>,

    /// この claude を起動したタブの PTY の id (`pty_spawn` が返した id)。突き止められなければ `None`。
    ///
    /// **racker が付与する** (claude_owner.rs)。ファイルに同名の欄があっても読まない:
    /// フロントはこれが一致したものを無条件で採用するので、外から書き込めてはいけない。
    #[serde(skip_deserializing)]
    pub pty_id: Option<String>,
}

/// `procStart` を文字列・数値のどちらでも読む。それ以外や読めない値は `None`。
fn deserialize_proc_start<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::Number(n)) => n.as_u64(),
        Some(serde_json::Value::String(s)) => s.trim().parse().ok(),
        _ => None,
    })
}

/// `kind` を文字列のときだけ読む。それ以外は `None`。
fn deserialize_kind<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::String(s)) => Some(s),
        _ => None,
    })
}

/// セッションディレクトリ 1 つぶんを読む。
///
/// ファイル名は `<pid>.json`。拡張子が `.json` でないものは無視する。
/// 壊れた JSON・読めないファイルは黙って飛ばす: 1 つの破損で
/// 他のセッションまで見失うほうが害が大きい。
pub fn read_sessions_dir(dir: &Path, distro: Option<&str>) -> Vec<ClaudeSession> {
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![]; // ディレクトリが無い = Claude を使っていない環境。エラーにしない
    };

    let mut out = vec![];
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else {
            continue; // 書き込み途中でロックされている等
        };
        let Ok(mut session) = serde_json::from_str::<ClaudeSession>(&text) else {
            continue; // 書き込み途中で JSON が壊れて見えることがある
        };
        session.distro = distro.map(|d| d.to_string());
        out.push(session);
    }
    out
}

/// WSL distro 内の `.claude/sessions` ディレクトリ候補を列挙する。
///
/// WSL のユーザー名は分からないため `\\wsl.localhost\<distro>\home` 配下を
/// 走査して、`.claude/sessions` を持つユーザーだけを拾う。root 直下も見る。
fn wsl_session_dirs(distro: &str) -> Vec<PathBuf> {
    let mut dirs = vec![];

    let home = PathBuf::from(format!(r"\\wsl.localhost\{distro}\home"));
    if let Ok(entries) = fs::read_dir(&home) {
        for entry in entries.flatten() {
            let candidate = entry.path().join(".claude").join("sessions");
            if candidate.is_dir() {
                dirs.push(candidate);
            }
        }
    }

    let root = PathBuf::from(format!(r"\\wsl.localhost\{distro}\root\.claude\sessions"));
    if root.is_dir() {
        dirs.push(root);
    }

    dirs
}

/// 起動中の Claude Code セッション一覧を返す Tauri command。
///
/// `distros` には **実際に WSL タブが開いている distro だけ** を渡すこと。
/// `\\wsl.localhost\` へのアクセスは停止中の WSL を起動させてしまうため、
/// 使っていない distro まで走査すると、ポーリングのたびに WSL を起こすことになる。
///
/// 読み取りに失敗した環境は黙って飛ばし、取れたぶんだけを返す。
///
/// 各セッションには、起動元のタブの PTY の id (`ptyId`) を突き止めて付ける
/// (claude_owner.rs)。突き止められなかったものは `null` のまま返す。
///
/// `(async)` は必須。これが無いとメインスレッドで実行される。この関数は
/// `\\wsl.localhost\` (9P 経由のネットワークファイルシステム) を走査するため、
/// WSL が停止中・応答不良のときは `read_dir` が数秒返らない。2 秒ごとに
/// 呼ばれるので、メインスレッドで動かすとウィンドウが慢性的に固まる。
#[tauri::command(async)]
pub fn list_claude_sessions(
    pty: tauri::State<PtyManager>,
    distros: Vec<String>,
) -> Vec<ClaudeSession> {
    let mut out = vec![];

    // Windows 側 (%USERPROFILE%\.claude\sessions)
    if let Some(home) = dirs::home_dir() {
        let dir = home.join(".claude").join("sessions");
        out.extend(read_sessions_dir(&dir, None));
    }

    // WSL 側 (\\wsl.localhost\<distro>\home\<user>\.claude\sessions)
    for distro in &distros {
        for dir in wsl_session_dirs(distro) {
            out.extend(read_sessions_dir(&dir, Some(distro)));
        }
    }

    claude_owner::assign_pty_ids(&mut out, &pty.live_shells(), &distros, now_ms());
    out
}

/// 現在時刻 (Unix ms)。取れなければ `i64::MAX` にして、すべてを鮮度切れ扱いにする
/// (判定しない側に倒す)。
fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    // assert_eq! は展開すると if/else になるため、アサーションを並べただけの
    // テストでも認知的複雑度が嵩む。テストは分岐網羅のために意図的に分岐が
    // 多くなるので、TS 側で test を対象外にしているのと揃えて許容する。
    #![allow(clippy::cognitive_complexity)]

    use super::*;
    use std::io::Write;

    /// テスト用の一時ディレクトリを作る (std だけで完結させる)。
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("racker-claude-sessions-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_file(dir: &Path, name: &str, content: &str) {
        let mut f = fs::File::create(dir.join(name)).unwrap();
        f.write_all(content.as_bytes()).unwrap();
    }

    const FULL: &str = r#"{
        "pid": 61716,
        "sessionId": "5b4197e0-8a0a-4098-9eff-b08d08019585",
        "cwd": "C:\\Users\\me\\dev\\racker-terminal",
        "startedAt": 1785220794995,
        "version": "2.1.220",
        "kind": "interactive",
        "name": "racker-terminal-c1",
        "updatedAt": 1785220796758,
        "status": "waiting",
        "waitingFor": "input needed",
        "statusUpdatedAt": 1785220796758
    }"#;

    #[test]
    fn reads_full_session_file() {
        let dir = temp_dir("full");
        write_file(&dir, "61716.json", FULL);

        let sessions = read_sessions_dir(&dir, None);

        assert_eq!(sessions.len(), 1);
        let s = &sessions[0];
        assert_eq!(s.pid, Some(61716));
        assert_eq!(
            s.session_id.as_deref(),
            Some("5b4197e0-8a0a-4098-9eff-b08d08019585")
        );
        assert_eq!(s.cwd.as_deref(), Some(r"C:\Users\me\dev\racker-terminal"));
        assert_eq!(s.status.as_deref(), Some("waiting"));
        assert_eq!(s.waiting_for.as_deref(), Some("input needed"));
        assert_eq!(s.name.as_deref(), Some("racker-terminal-c1"));
        assert_eq!(s.version.as_deref(), Some("2.1.220"));
        assert_eq!(s.distro, None);
    }

    #[test]
    fn tags_distro_for_wsl_sessions() {
        let dir = temp_dir("distro");
        write_file(&dir, "42.json", FULL);

        let sessions = read_sessions_dir(&dir, Some("Ubuntu-22.04"));

        assert_eq!(sessions[0].distro.as_deref(), Some("Ubuntu-22.04"));
    }

    #[test]
    fn skips_broken_json_but_keeps_others() {
        let dir = temp_dir("broken");
        write_file(&dir, "1.json", "{ this is not json");
        write_file(&dir, "2.json", FULL);

        let sessions = read_sessions_dir(&dir, None);

        // 壊れた 1 件のせいで健全な 1 件まで失わないこと
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].pid, Some(61716));
    }

    #[test]
    fn ignores_non_json_files() {
        let dir = temp_dir("nonjson");
        write_file(&dir, "readme.txt", "hello");
        write_file(&dir, "3.json", FULL);

        assert_eq!(read_sessions_dir(&dir, None).len(), 1);
    }

    #[test]
    fn tolerates_missing_fields() {
        // 将来フィールドが削られても、取れるぶんだけ読めること
        let dir = temp_dir("partial");
        write_file(&dir, "9.json", r#"{"pid": 9, "cwd": "/home/me/dev"}"#);

        let sessions = read_sessions_dir(&dir, None);

        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].pid, Some(9));
        assert_eq!(sessions[0].session_id, None);
        assert_eq!(sessions[0].status, None);
    }

    #[test]
    fn tolerates_unknown_fields() {
        // 将来フィールドが増えてもパースが落ちないこと
        let dir = temp_dir("unknown");
        write_file(&dir, "9.json", r#"{"pid": 9, "brandNewField": {"a": 1}}"#);

        assert_eq!(read_sessions_dir(&dir, None).len(), 1);
    }

    #[test]
    fn reads_proc_start_as_string_or_number() {
        // Windows の claude は FILETIME を文字列で書く。数値で書かれても読めること
        let s: ClaudeSession =
            serde_json::from_str(r#"{"pid": 1, "procStart": "134087654321098765"}"#).unwrap();
        assert_eq!(s.proc_start, Some(134_087_654_321_098_765));

        let s: ClaudeSession = serde_json::from_str(r#"{"pid": 1, "procStart": 98765}"#).unwrap();
        assert_eq!(s.proc_start, Some(98765));
    }

    #[test]
    fn unreadable_proc_start_does_not_drop_the_session() {
        // procStart が読めなくても、セッション自体は読めること (判定しないだけ)
        for json in [
            r#"{"pid": 1}"#,
            r#"{"pid": 1, "procStart": null}"#,
            r#"{"pid": 1, "procStart": "abc"}"#,
            r#"{"pid": 1, "procStart": -5}"#,
            r#"{"pid": 1, "procStart": {"x": 1}}"#,
        ] {
            let s: ClaudeSession = serde_json::from_str(json).unwrap();
            assert_eq!(s.pid, Some(1), "{json}");
            assert_eq!(s.proc_start, None, "{json}");
        }
    }

    #[test]
    fn unreadable_kind_does_not_drop_the_session() {
        // kind が文字列でなくても、セッション自体は読めること (kind が無いものとして扱う)
        for json in [
            r#"{"pid": 1}"#,
            r#"{"pid": 1, "kind": null}"#,
            r#"{"pid": 1, "kind": 5}"#,
            r#"{"pid": 1, "kind": {"x": 1}}"#,
            r#"{"pid": 1, "kind": ["interactive"]}"#,
        ] {
            let s: ClaudeSession = serde_json::from_str(json).unwrap();
            assert_eq!(s.pid, Some(1), "{json}");
            assert_eq!(s.kind, None, "{json}");
        }
    }

    #[test]
    fn pty_id_in_the_file_is_ignored() {
        // ptyId は racker が突き止めて付けるもの。ファイルに書かれていても信じない
        let s: ClaudeSession = serde_json::from_str(r#"{"pid": 1, "ptyId": "forged"}"#).unwrap();
        assert_eq!(s.pty_id, None);
    }

    #[test]
    fn serializes_pty_id_and_kind_for_the_front() {
        let mut s: ClaudeSession =
            serde_json::from_str(r#"{"pid": 1, "kind": "interactive", "procStart": "5"}"#).unwrap();
        let json = serde_json::to_value(&s).unwrap();
        // 突き止められなければ null で届く
        assert_eq!(json["ptyId"], serde_json::Value::Null);
        assert_eq!(json["kind"], "interactive");

        s.pty_id = Some("pty-a".to_string());
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["ptyId"], "pty-a");
    }

    #[test]
    fn missing_directory_returns_empty() {
        let dir = std::env::temp_dir().join("racker-claude-sessions-does-not-exist");
        let _ = fs::remove_dir_all(&dir);

        assert!(read_sessions_dir(&dir, None).is_empty());
    }
}
