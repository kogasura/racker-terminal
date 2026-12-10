//! Claude Code のセッションが、racker のどのタブ (PTY) から起動されたかを突き止める。
//!
//! ## なぜ必要か
//!
//! 手動で `claude` と打ったタブの追跡は、これまで作業フォルダの一致だけで行っていた。
//! そのため、cd した先で起動した claude や、同じフォルダのタブが複数あるときに
//! どのタブのものか決められず、紐付かない・再起動で再開されない、が起きていた。
//! ここでは claude のプロセスそのものから起動元の PTY を突き止め、フロントに
//! `ptyId` として渡す (フロントは一致したものを無条件で採用する)。
//!
//! ## 仕組み
//!
//! - PTY の起動時に、環境変数 `RACKER_PTY_ID=<pty id>` を渡しておく (pty.rs)。
//! - Windows の claude: 親プロセスを 3 段以内たどって、PTY のシェルに当たるかを見る。
//! - WSL の claude: `\\wsl.localhost\<distro>\proc\<pid>\environ` から目印を読む。
//!   wsl.exe の対話セッションの中継 (`Relay(...)`) の下にいることも確かめる。
//! - どちらも、セッションファイルの `procStart` が実プロセスの開始時刻と一致するときだけ
//!   判定する。pid は使い回されるので、一致を見ないと別のプロセスを調べてしまう。
//!
//! 取れなかったものはすべて `None` に倒す。フロントは従来どおり cwd で照合するので、
//! 判定できないことで悪化はしない (claude_sessions.rs の「取れないことを許容する」方針)。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::LazyLock;

use parking_lot::Mutex;

use crate::claude_sessions::ClaudeSession;
use crate::pty::LiveShell;

/// PTY ごとに渡す目印の環境変数名。値は `pty_spawn` が返す id と同じ文字列。
pub const PTY_ID_ENV: &str = "RACKER_PTY_ID";

/// Windows で親をたどる段数の上限。
///
/// 直接打てば claude ← shell (1 段)、npm の shim 経由でも node ← cmd ← shell (2 段)
/// で足りる。広げすぎると、タブから `code .` で開いた VS Code の中の claude
/// (claude ← pwsh ← Code ← Code ← shell) まで、そのタブのものとして拾ってしまう。
const MAX_WINDOWS_HOPS: usize = 3;

/// WSL で `Relay(` を探して ppid をたどる段数の上限。
///
/// 実機では bash ← nu ← `Relay(3735)` ← SessionLeader ← init で、2 段目で当たる。
/// シェルを何段か重ねても届くよう余裕を持たせている。
const MAX_WSL_HOPS: usize = 8;

/// これより長く更新の無いセッションは調べない (3 日)。
///
/// **TS の `SESSION_STALE_MS` (src/lib/claudeSessions.ts) と同じ値にすること。**
/// フロントはこれより古いセッションを亡霊として捨てるので、調べても使われない。
/// WSL の判定は 9P 越しの読み取りになるため、捨てられるものに払うコストを省く。
const SESSION_STALE_MS: i64 = 3 * 24 * 60 * 60 * 1000;

// ─── 判定に使う純関数 ────────────────────────────────────────────────────────

/// `/proc/<pid>/stat` から使う欄だけを取り出したもの。
#[derive(Debug, Clone, PartialEq, Eq)]
struct ProcStat {
    /// 2 欄目。括弧の中身 (`Relay(3735)` など)。
    comm: String,
    /// 4 欄目。
    ppid: u32,
    /// 22 欄目。起動からのクロック tick 数。claude はこれを `procStart` に書く。
    starttime: u64,
}

/// `/proc/<pid>/stat` の 1 行を読む。壊れていれば `None`。
///
/// comm は空白や `)` を含みうる (`Relay(3735)` もそう) ので、空白で素直に割ると
/// 欄がずれる。comm は最後の `)` までと決め打ちし、その後ろを空白で割る。
fn parse_proc_stat(line: &str) -> Option<ProcStat> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    if close < open {
        return None;
    }
    let comm = line[open + 1..close].to_string();
    // rest[0] が 3 欄目 (state)。n 欄目は rest[n - 3]。
    let rest: Vec<&str> = line[close + 1..].split_whitespace().collect();
    let ppid = rest.get(4 - 3)?.parse().ok()?;
    let starttime = rest.get(22 - 3)?.parse().ok()?;
    Some(ProcStat {
        comm,
        ppid,
        starttime,
    })
}

/// NUL 区切りの環境変数ブロック (`/proc/<pid>/environ`) から `name` の値を取り出す。
///
/// `NAME=` まで含めて一致を見る。名前の前方一致 (`RACKER_PTY_ID_X=`) は別の変数なので拾わない。
fn env_value(environ: &[u8], name: &str) -> Option<String> {
    environ.split(|&b| b == 0).find_map(|entry| {
        let value = entry.strip_prefix(name.as_bytes())?.strip_prefix(b"=")?;
        String::from_utf8(value.to_vec()).ok()
    })
}

/// Windows の claude の親をたどり、PTY のシェルに当たればその pty id を返す。
///
/// OS への問い合わせは引数で受け取る (テストで差し替えるため)。
/// - `parent_of`: pid → 親の pid (Toolhelp のスナップショット)
/// - `start_of`: pid → 開始時刻の FILETIME (GetProcessTimes)
///
/// pid は使い回されるので、次の 3 つで取り違えを防ぐ。
/// - 起点の開始時刻が `procStart` と一致すること (セッションファイルが今の claude のものか)
/// - 段ごとに「親の開始時刻 ≦ 子の開始時刻」(親が死んで pid を別のプロセスが使っていないか)
/// - シェルとの一致は pid と開始時刻の両方で見る
fn find_windows_owner(
    claude_pid: u32,
    proc_start: u64,
    parent_of: impl Fn(u32) -> Option<u32>,
    start_of: impl Fn(u32) -> Option<u64>,
    shells: &[LiveShell],
) -> Option<String> {
    let mut child = claude_pid;
    let mut child_start = start_of(child).filter(|&s| s == proc_start)?;
    for _ in 0..MAX_WINDOWS_HOPS {
        let parent = parent_of(child).filter(|&p| p != child && p != 0)?;
        let parent_start = start_of(parent).filter(|&s| s <= child_start)?;
        if let Some(shell) = shells
            .iter()
            .find(|s| s.shell_pid == Some(parent) && s.shell_start == Some(parent_start))
        {
            return Some(shell.pty_id.clone());
        }
        child = parent;
        child_start = parent_start;
    }
    None
}

/// WSL の claude が、wsl.exe の対話セッションの中継 (`Relay(`) の下にいるかを確かめる。
///
/// - `Some(true)`: 中継に当たった
/// - `Some(false)`: 先に pid 1 / 0 に着いた、または段数の上限を超えた
/// - `None`: 途中の stat が読めなかった (判定できない)
///
/// 中継に当たらないのは tmux・screen・VS Code Server など、デーモンになった経路。
/// これらは**別のタブの環境変数を引き継いでいる**ことがあり、目印をそのまま信じると
/// 取り違える。
fn reaches_wsl_relay(
    start: &ProcStat,
    read_stat: impl Fn(u32) -> Option<ProcStat>,
) -> Option<bool> {
    let mut ppid = start.ppid;
    for _ in 0..MAX_WSL_HOPS {
        if ppid <= 1 {
            return Some(false);
        }
        let stat = read_stat(ppid)?;
        if stat.comm.starts_with("Relay(") {
            return Some(true);
        }
        ppid = stat.ppid;
    }
    Some(false)
}

/// WSL の判定結果。控え (キャッシュ) にもこの形で入れる。
///
/// 「判定できなかった」は控えない (次の巡回で読み直す) ので、ここには含めず
/// `Option<Verdict>` の `None` で表す。
#[derive(Debug, Clone, PartialEq, Eq)]
enum Verdict {
    /// この PTY から起動された。
    Owner(String),
    /// 確実に racker の生きているタブのものではない。
    NotOurs,
}

fn owner_if_live(id: &str, is_live: impl Fn(&str) -> bool) -> Verdict {
    if is_live(id) {
        Verdict::Owner(id.to_string())
    } else {
        // 目印は PTY ごとに新しい UUID。今生きていない id は、この先も生き返らない
        Verdict::NotOurs
    }
}

/// WSL の claude 1 件を判定する。OS への問い合わせは引数で受け取る。
///
/// 控えがあれば使う。ただし claude の stat は毎回 1 度読み、開始時刻が
/// `procStart` と一致すること (= 同じ claude がまだ動いていること) を確かめる。
fn probe_wsl(
    pid: u32,
    proc_start: u64,
    cached: Option<&Verdict>,
    read_stat: impl Fn(u32) -> Option<ProcStat>,
    read_environ: impl FnOnce() -> Option<Vec<u8>>,
    is_live: impl Fn(&str) -> bool,
) -> Option<Verdict> {
    if cached == Some(&Verdict::NotOurs) {
        return Some(Verdict::NotOurs);
    }
    let stat = read_stat(pid)?;
    if stat.starttime != proc_start {
        // pid が別のプロセスに使い回されている = セッションファイルの claude はもう居ない
        return Some(Verdict::NotOurs);
    }
    if let Some(Verdict::Owner(id)) = cached {
        return Some(owner_if_live(id, is_live));
    }
    if !reaches_wsl_relay(&stat, read_stat)? {
        return Some(Verdict::NotOurs);
    }
    let environ = read_environ()?;
    Some(match env_value(&environ, PTY_ID_ENV) {
        Some(id) => owner_if_live(&id, is_live),
        None => Verdict::NotOurs,
    })
}

/// 鮮度切れのセッションか。TS の `freshSessions` と同じ判定にする。
///
/// 時刻が無いものは鮮度を判定できないので、安全側に倒して切れているとみなす。
/// ゲスト側の時計が進んでいて未来の時刻になっているものは切れていない扱い。
fn is_stale(session: &ClaudeSession, now_ms: i64) -> bool {
    match session.updated_at.or(session.started_at) {
        Some(last) => now_ms.saturating_sub(last) > SESSION_STALE_MS,
        None => true,
    }
}

/// 判定に回すセッションなら `(pid, procStart)` を返す。
///
/// procStart を書かない古い claude は、pid の使い回しを見分けられないので判定しない。
fn probe_target(session: &ClaudeSession, now_ms: i64) -> Option<(u32, u64)> {
    if is_stale(session, now_ms) {
        return None;
    }
    Some((session.pid?, session.proc_start?))
}

/// 判定に回すセッションにだけ `owner_of(distro, pid, procStart)` を呼び、`pty_id` を埋める。
fn fill_pty_ids(
    sessions: &mut [ClaudeSession],
    now_ms: i64,
    mut owner_of: impl FnMut(Option<&str>, u32, u64) -> Option<String>,
) {
    for session in sessions.iter_mut() {
        if let Some((pid, proc_start)) = probe_target(session, now_ms) {
            session.pty_id = owner_of(session.distro.as_deref(), pid, proc_start);
        }
    }
}

// ─── WSL の判定結果の控え ────────────────────────────────────────────────────
//
// WSL の判定は 9P 越しに 5〜10 回の小さな読み取りになる。claude が動いている間は
// 結果が変わらないので、(distro, pid, procStart) ごとに控えておく。
// 控えるのは「確定した pty id」と「確実に違う」の 2 種類だけ。読めなかったものは
// 次の巡回で読み直す。

type CacheKey = (String, u32, u64);

static WSL_VERDICTS: LazyLock<Mutex<HashMap<CacheKey, Verdict>>> = LazyLock::new(Default::default);

/// 今回の巡回で見えなかったキーを捨てる。
///
/// 捨てる対象は**今回走査した distro のものだけ**。フロントは WSL 側を間引いて
/// 呼ぶので (shouldPollWsl)、distro を渡さない巡回で全部捨てると控えが役に立たない。
fn prune_cache(
    cache: &mut HashMap<CacheKey, Verdict>,
    scanned_distros: &[String],
    seen: &HashSet<CacheKey>,
) {
    cache.retain(|key, _| seen.contains(key) || !scanned_distros.contains(&key.0));
}

fn wsl_proc_path(distro: &str, pid: u32, name: &str) -> String {
    format!(r"\\wsl.localhost\{distro}\proc\{pid}\{name}")
}

fn read_wsl_stat(distro: &str, pid: u32) -> Option<ProcStat> {
    let text = fs::read_to_string(wsl_proc_path(distro, pid, "stat")).ok()?;
    parse_proc_stat(&text)
}

fn read_wsl_environ(distro: &str, pid: u32) -> Option<Vec<u8>> {
    fs::read(wsl_proc_path(distro, pid, "environ")).ok()
}

fn is_live_pty(shells: &[LiveShell], id: &str) -> bool {
    shells.iter().any(|s| s.pty_id == id)
}

fn wsl_owner(key: &CacheKey, shells: &[LiveShell]) -> Option<String> {
    let (distro, pid, proc_start) = key;
    let cached = WSL_VERDICTS.lock().get(key).cloned();
    // 読み取りの間は控えのロックを持たない (9P は WSL の状態次第で数秒返らない)
    let verdict = probe_wsl(
        *pid,
        *proc_start,
        cached.as_ref(),
        |p| read_wsl_stat(distro, p),
        || read_wsl_environ(distro, *pid),
        |id| is_live_pty(shells, id),
    )?;
    WSL_VERDICTS.lock().insert(key.clone(), verdict.clone());
    match verdict {
        Verdict::Owner(id) => Some(id),
        Verdict::NotOurs => None,
    }
}

fn windows_owner(
    pid: u32,
    proc_start: u64,
    parents: &HashMap<u32, u32>,
    shells: &[LiveShell],
) -> Option<String> {
    find_windows_owner(
        pid,
        proc_start,
        |p| parents.get(&p).copied(),
        os::process_start_time,
        shells,
    )
}

/// セッション一覧の各要素に、起動元の PTY の id (`pty_id`) を埋める。
///
/// - `shells`: 生きている PTY (`PtyManager::live_shells`)
/// - `scanned_distros`: 今回セッションを走査した distro (控えの捨て方に使う)
/// - `now_ms`: 鮮度の判定に使う現在時刻 (Unix ms)
pub fn assign_pty_ids(
    sessions: &mut [ClaudeSession],
    shells: &[LiveShell],
    scanned_distros: &[String],
    now_ms: i64,
) {
    // プロセスの親の表は、1 回の巡回につき 1 回だけ作る (Windows の claude がいるときだけ)
    let mut parents: Option<HashMap<u32, u32>> = None;
    let mut seen = HashSet::new();
    fill_pty_ids(sessions, now_ms, |distro, pid, proc_start| match distro {
        None => {
            let parents = parents.get_or_insert_with(|| os::parent_table().unwrap_or_default());
            windows_owner(pid, proc_start, parents, shells)
        }
        Some(distro) => {
            let key = (distro.to_string(), pid, proc_start);
            let owner = wsl_owner(&key, shells);
            seen.insert(key);
            owner
        }
    });
    prune_cache(&mut WSL_VERDICTS.lock(), scanned_distros, &seen);
}

// ─── OS への問い合わせ ───────────────────────────────────────────────────────

/// プロセスの開始時刻 (FILETIME を u64 にしたもの) を返す。取れなければ `None`。
///
/// claude が `procStart` に書く値 (Windows では FILETIME の 10 進数) と同じ形。
/// PTY のシェルの開始時刻を控えるのにも使う (pty.rs)。
pub fn process_start_time(pid: u32) -> Option<u64> {
    os::process_start_time(pid)
}

#[cfg(windows)]
mod os {
    use std::collections::HashMap;
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

    use windows_sys::Win32::Foundation::{FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// 全プロセスの「pid → 親の pid」の表を作る。失敗したら `None`。
    pub fn parent_table() -> Option<HashMap<u32, u32>> {
        // SAFETY: 引数の妥当性だけが要件の Win32 呼び出し。失敗は INVALID_HANDLE_VALUE で返る。
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE || raw.is_null() {
            return None;
        }
        // SAFETY: 直前に開いた有効なハンドル。所有権を移し、drop で 1 度だけ閉じる。
        let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };

        let mut entry = PROCESSENTRY32W {
            dwSize: u32::try_from(size_of::<PROCESSENTRY32W>()).ok()?,
            ..Default::default()
        };
        let mut table = HashMap::new();
        // SAFETY: snapshot は有効なハンドル、entry は dwSize を設定済みの構造体。
        let mut ok = unsafe { Process32FirstW(snapshot.as_raw_handle(), &raw mut entry) } != 0;
        while ok {
            table.insert(entry.th32ProcessID, entry.th32ParentProcessID);
            // SAFETY: 同上。
            ok = unsafe { Process32NextW(snapshot.as_raw_handle(), &raw mut entry) } != 0;
        }
        Some(table)
    }

    /// プロセスの開始時刻 (FILETIME) を返す。開けない・取れないなら `None`。
    pub fn process_start_time(pid: u32) -> Option<u64> {
        // SAFETY: 引数の妥当性だけが要件の Win32 呼び出し。失敗は null で返る。
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        // SAFETY: 直前に開いた有効なハンドル。所有権を移し、drop で 1 度だけ閉じる。
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };

        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: process は有効なハンドル、書き込み先はすべて有効な参照。
        let ok = unsafe {
            GetProcessTimes(
                process.as_raw_handle(),
                &raw mut creation,
                &raw mut exit,
                &raw mut kernel,
                &raw mut user,
            )
        } != 0;
        ok.then(|| (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime))
    }
}

#[cfg(not(windows))]
mod os {
    use std::collections::HashMap;

    /// Windows 以外では作らない (Toolhelp は Windows 固有)。
    pub fn parent_table() -> Option<HashMap<u32, u32>> {
        None
    }

    /// Windows 以外では取らない (FILETIME は Windows 固有の形)。
    pub fn process_start_time(_pid: u32) -> Option<u64> {
        None
    }
}

#[cfg(test)]
mod tests {
    // assert_eq! を並べただけのテストでも認知的複雑度が嵩むため、他のテストと揃えて許容する。
    #![allow(clippy::cognitive_complexity)]

    use super::*;

    fn stat(comm: &str, ppid: u32, starttime: u64) -> ProcStat {
        ProcStat {
            comm: comm.to_string(),
            ppid,
            starttime,
        }
    }

    /// 22 欄目まである stat 行を組み立てる (使わない欄は 0 で埋める)。
    fn stat_line(pid: u32, comm: &str, ppid: u32, starttime: u64) -> String {
        // 3 欄目 state、4 欄目 ppid、5〜21 欄目 (17 個)、22 欄目 starttime、以降も少し続く
        let filler = vec!["0"; 17].join(" ");
        format!("{pid} ({comm}) S {ppid} {filler} {starttime} 1 2 3\n")
    }

    fn shell(pty_id: &str, pid: u32, start: u64) -> LiveShell {
        LiveShell {
            pty_id: pty_id.to_string(),
            shell_pid: Some(pid),
            shell_start: Some(start),
        }
    }

    // ─── parse_proc_stat ─────────────────────────────────────────────────────

    #[test]
    fn stat_reads_ppid_and_starttime() {
        let s = parse_proc_stat(&stat_line(4242, "claude", 100, 987_654)).unwrap();
        assert_eq!(s, stat("claude", 100, 987_654));
    }

    #[test]
    fn stat_survives_spaces_and_parens_in_comm() {
        // comm に空白や ')' があっても欄がずれないこと
        let s = parse_proc_stat(&stat_line(7, "Relay(3735)", 6, 55)).unwrap();
        assert_eq!(s, stat("Relay(3735)", 6, 55));

        let s = parse_proc_stat(&stat_line(8, "a b) c", 9, 77)).unwrap();
        assert_eq!(s, stat("a b) c", 9, 77));
    }

    #[test]
    fn broken_stat_is_none() {
        assert_eq!(parse_proc_stat(""), None);
        assert_eq!(parse_proc_stat("123 claude S 1 2 3"), None); // 括弧が無い
        assert_eq!(parse_proc_stat("123 (claude) S 1 2 3"), None); // 22 欄目まで無い
        assert_eq!(parse_proc_stat(") 1 (x"), None); // 括弧が逆順
        let bad = stat_line(1, "c", 2, 3).replace(" 2 ", " x ");
        assert_eq!(parse_proc_stat(&bad), None); // ppid が数値でない
    }

    // ─── env_value ───────────────────────────────────────────────────────────

    #[test]
    fn env_value_finds_the_variable() {
        let env = b"PATH=/usr/bin\0RACKER_PTY_ID=abc-123\0HOME=/home/me\0";
        assert_eq!(env_value(env, PTY_ID_ENV).as_deref(), Some("abc-123"));
    }

    #[test]
    fn env_value_ignores_prefixed_names() {
        // 名前の前方一致は別の変数。拾ってはいけない
        let env = b"RACKER_PTY_ID_X=wrong\0XRACKER_PTY_ID=wrong\0";
        assert_eq!(env_value(env, PTY_ID_ENV), None);

        let env = b"RACKER_PTY_ID_X=wrong\0RACKER_PTY_ID=right\0";
        assert_eq!(env_value(env, PTY_ID_ENV).as_deref(), Some("right"));
    }

    #[test]
    fn env_value_is_none_when_absent() {
        assert_eq!(env_value(b"PATH=/bin\0HOME=/root\0", PTY_ID_ENV), None);
        assert_eq!(env_value(b"", PTY_ID_ENV), None);
    }

    // ─── Windows の親たどり ──────────────────────────────────────────────────

    /// pid → (親の pid, 開始時刻) の表から、find_windows_owner に渡す 2 つの関数を作って呼ぶ。
    fn walk(
        table: &[(u32, u32, u64)],
        claude: u32,
        proc_start: u64,
        shells: &[LiveShell],
    ) -> Option<String> {
        let map: HashMap<u32, (u32, u64)> = table.iter().map(|&(p, pp, t)| (p, (pp, t))).collect();
        find_windows_owner(
            claude,
            proc_start,
            |p| map.get(&p).map(|e| e.0),
            |p| map.get(&p).map(|e| e.1),
            shells,
        )
    }

    #[test]
    fn windows_finds_the_shell_directly_above() {
        // claude(10) ← shell(5)
        let table = [(10, 5, 200), (5, 1, 100)];
        let shells = [shell("pty-a", 5, 100)];
        assert_eq!(walk(&table, 10, 200, &shells).as_deref(), Some("pty-a"));
    }

    #[test]
    fn windows_finds_the_shell_within_three_hops() {
        // claude(10) ← node(9) ← cmd(8) ← shell(5): 3 段目
        let table = [(10, 9, 400), (9, 8, 300), (8, 5, 200), (5, 1, 100)];
        let shells = [shell("pty-a", 5, 100)];
        assert_eq!(walk(&table, 10, 400, &shells).as_deref(), Some("pty-a"));
    }

    #[test]
    fn windows_does_not_reach_a_shell_four_hops_away() {
        // VS Code の中の claude: claude ← pwsh ← Code ← Code ← shell (4 段目)
        let table = [
            (10, 9, 500),
            (9, 8, 400),
            (8, 7, 300),
            (7, 5, 200),
            (5, 1, 100),
        ];
        let shells = [shell("pty-a", 5, 100)];
        assert_eq!(walk(&table, 10, 500, &shells), None);
    }

    #[test]
    fn windows_stops_when_a_parent_started_after_its_child() {
        // 親の pid を後から別のプロセスが使っている (開始時刻が子より後)
        let table = [(10, 5, 200), (5, 1, 300)];
        let shells = [shell("pty-a", 5, 300)];
        assert_eq!(walk(&table, 10, 200, &shells), None);
    }

    #[test]
    fn windows_requires_the_shell_start_time_to_match() {
        // pid は同じでも開始時刻が違えば別のシェル
        let table = [(10, 5, 200), (5, 1, 100)];
        let shells = [shell("pty-a", 5, 99)];
        assert_eq!(walk(&table, 10, 200, &shells), None);
    }

    #[test]
    fn windows_requires_proc_start_to_match_the_claude() {
        // セッションファイルの procStart と、今その pid にいるプロセスの開始時刻が違う
        let table = [(10, 5, 200), (5, 1, 100)];
        let shells = [shell("pty-a", 5, 100)];
        assert_eq!(walk(&table, 10, 201, &shells), None);
    }

    #[test]
    fn windows_stops_on_cycles() {
        // 親の表が循環していても止まること (段数の上限と自己参照の打ち切り)
        let table = [(10, 9, 100), (9, 10, 100)];
        assert_eq!(walk(&table, 10, 100, &[]), None);
        let table = [(10, 10, 100)];
        assert_eq!(walk(&table, 10, 100, &[shell("pty-a", 10, 100)]), None);
    }

    #[test]
    fn windows_returns_none_when_the_claude_is_gone() {
        let shells = [shell("pty-a", 5, 100)];
        assert_eq!(walk(&[(5, 1, 100)], 10, 200, &shells), None);
    }

    // ─── WSL の親たどり ──────────────────────────────────────────────────────

    fn relay_walk(table: &[(u32, ProcStat)], start: &ProcStat) -> Option<bool> {
        let map: HashMap<u32, ProcStat> = table.iter().cloned().collect();
        reaches_wsl_relay(start, |p| map.get(&p).cloned())
    }

    #[test]
    fn wsl_reaches_the_relay() {
        // claude ← bash(30) ← nu(20) ← Relay(3735)(15) ← SessionLeader(14) ← init(1)
        let table = [
            (30, stat("bash", 20, 0)),
            (20, stat("nu", 15, 0)),
            (15, stat("Relay(3735)", 14, 0)),
            (14, stat("SessionLeader", 1, 0)),
        ];
        assert_eq!(relay_walk(&table, &stat("claude", 30, 0)), Some(true));
    }

    #[test]
    fn wsl_rejects_daemonized_paths() {
        // tmux のように、中継に当たる前に init に着く
        let table = [(30, stat("bash", 20, 0)), (20, stat("tmux: server", 1, 0))];
        assert_eq!(relay_walk(&table, &stat("claude", 30, 0)), Some(false));
        // 親が init (1) や 0 そのもの
        assert_eq!(relay_walk(&[], &stat("claude", 1, 0)), Some(false));
        assert_eq!(relay_walk(&[], &stat("claude", 0, 0)), Some(false));
    }

    #[test]
    fn wsl_gives_up_beyond_eight_hops() {
        // 100 ← 101 ← … と 9 段続いた先に中継がある
        let mut table: Vec<(u32, ProcStat)> =
            (100..109).map(|p| (p, stat("sh", p + 1, 0))).collect();
        table.push((109, stat("Relay(1)", 1, 0)));
        assert_eq!(relay_walk(&table, &stat("claude", 100, 0)), Some(false));

        // 8 段目ちょうどなら届く
        let mut table: Vec<(u32, ProcStat)> =
            (100..107).map(|p| (p, stat("sh", p + 1, 0))).collect();
        table.push((107, stat("Relay(1)", 1, 0)));
        assert_eq!(relay_walk(&table, &stat("claude", 100, 0)), Some(true));
    }

    #[test]
    fn wsl_walk_is_undecided_when_a_stat_cannot_be_read() {
        assert_eq!(relay_walk(&[], &stat("claude", 30, 0)), None);
    }

    // ─── WSL の判定 ──────────────────────────────────────────────────────────

    /// claude(50) ← bash(30) ← Relay(15) の表と、environ を返す probe を組み立てる。
    fn probe_with(
        cached: Option<&Verdict>,
        proc_start: u64,
        environ: &[u8],
        live: &[&str],
    ) -> Option<Verdict> {
        let table: HashMap<u32, ProcStat> = [
            (50, stat("claude", 30, 777)),
            (30, stat("bash", 15, 700)),
            (15, stat("Relay(3735)", 14, 600)),
        ]
        .into_iter()
        .collect();
        probe_wsl(
            50,
            proc_start,
            cached,
            |p| table.get(&p).cloned(),
            || Some(environ.to_vec()),
            |id| live.contains(&id),
        )
    }

    #[test]
    fn wsl_probe_returns_the_live_pty_id() {
        let v = probe_with(None, 777, b"RACKER_PTY_ID=pty-a\0", &["pty-a"]);
        assert_eq!(v, Some(Verdict::Owner("pty-a".to_string())));
    }

    #[test]
    fn wsl_probe_rejects_ids_of_dead_ptys() {
        // 前回の racker のタブから生き残った claude など
        let v = probe_with(None, 777, b"RACKER_PTY_ID=old\0", &["pty-a"]);
        assert_eq!(v, Some(Verdict::NotOurs));
    }

    #[test]
    fn wsl_probe_rejects_mismatched_proc_start() {
        let v = probe_with(None, 778, b"RACKER_PTY_ID=pty-a\0", &["pty-a"]);
        assert_eq!(v, Some(Verdict::NotOurs));
    }

    #[test]
    fn wsl_probe_without_the_marker_is_not_ours() {
        let v = probe_with(None, 777, b"PATH=/bin\0", &["pty-a"]);
        assert_eq!(v, Some(Verdict::NotOurs));
    }

    #[test]
    fn wsl_probe_trusts_the_cache_only_while_the_pty_lives() {
        let cached = Verdict::Owner("pty-a".to_string());
        // environ は読まない (空でも控えの id が返る)
        assert_eq!(
            probe_with(Some(&cached), 777, b"", &["pty-a"]),
            Some(cached.clone())
        );
        // PTY が閉じたら確実に違う
        assert_eq!(
            probe_with(Some(&cached), 777, b"", &[]),
            Some(Verdict::NotOurs)
        );
        // 控えがあっても、claude が入れ替わっていれば違う
        assert_eq!(
            probe_with(Some(&cached), 778, b"", &["pty-a"]),
            Some(Verdict::NotOurs)
        );
    }

    #[test]
    fn wsl_probe_skips_reads_for_known_strangers() {
        let v = probe_wsl(
            50,
            777,
            Some(&Verdict::NotOurs),
            |_| panic!("確実に違うと控えたものは読まない"),
            || panic!("確実に違うと控えたものは読まない"),
            |_| true,
        );
        assert_eq!(v, Some(Verdict::NotOurs));
    }

    #[test]
    fn wsl_probe_is_undecided_when_unreadable() {
        let v = probe_wsl(50, 777, None, |_| None, || None, |_| true);
        assert_eq!(v, None);
    }

    // ─── 鮮度と控え ──────────────────────────────────────────────────────────

    const NOW: i64 = 1_800_000_000_000;

    fn session(pid: u32, proc_start: Option<u64>, updated_at: Option<i64>) -> ClaudeSession {
        let mut s: ClaudeSession = serde_json::from_str("{}").unwrap();
        s.pid = Some(pid);
        s.proc_start = proc_start;
        s.updated_at = updated_at;
        s
    }

    #[test]
    fn stale_sessions_are_not_probed() {
        let mut sessions = vec![
            session(1, Some(10), Some(NOW - SESSION_STALE_MS - 1)), // 鮮度切れ
            session(2, Some(20), Some(NOW - SESSION_STALE_MS)),     // 境界は調べる
            session(3, Some(30), None),                             // 時刻が無い
            session(4, None, Some(NOW)),                            // procStart が無い
        ];
        let mut probed = vec![];
        fill_pty_ids(&mut sessions, NOW, |_, pid, _| {
            probed.push(pid);
            Some(format!("pty-{pid}"))
        });
        assert_eq!(probed, vec![2]);
        assert_eq!(sessions[0].pty_id, None);
        assert_eq!(sessions[1].pty_id.as_deref(), Some("pty-2"));
    }

    #[test]
    fn started_at_is_used_when_updated_at_is_missing() {
        let mut s = session(1, Some(10), None);
        s.started_at = Some(NOW - 1000);
        assert!(!is_stale(&s, NOW));
        s.started_at = Some(NOW - SESSION_STALE_MS - 1);
        assert!(is_stale(&s, NOW));
    }

    #[test]
    fn cache_drops_keys_not_seen_this_round() {
        let key = |d: &str, pid: u32| (d.to_string(), pid, 1u64);
        let mut cache: HashMap<CacheKey, Verdict> = [
            (key("Ubuntu", 1), Verdict::NotOurs),
            (key("Ubuntu", 2), Verdict::Owner("pty-a".into())),
            (key("Debian", 3), Verdict::NotOurs),
        ]
        .into_iter()
        .collect();
        let seen: HashSet<CacheKey> = [key("Ubuntu", 2)].into_iter().collect();

        prune_cache(&mut cache, &["Ubuntu".to_string()], &seen);

        // 走査した Ubuntu のうち見えなかった 1 は消え、見えた 2 は残る。
        // 今回走査していない Debian は判断材料が無いので残す。
        assert!(!cache.contains_key(&key("Ubuntu", 1)));
        assert!(cache.contains_key(&key("Ubuntu", 2)));
        assert!(cache.contains_key(&key("Debian", 3)));
    }

    #[test]
    fn cache_is_kept_on_windows_only_rounds() {
        // WSL を間引いた巡回 (distro を渡さない) で控えが消えないこと
        let mut cache: HashMap<CacheKey, Verdict> =
            [(("Ubuntu".to_string(), 1, 1), Verdict::NotOurs)]
                .into_iter()
                .collect();
        prune_cache(&mut cache, &[], &HashSet::new());
        assert_eq!(cache.len(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn reads_own_process_start_time_and_parent() {
        // 実 OS 呼び出しの疎通確認: 自プロセスの開始時刻と親が取れること
        let me = std::process::id();
        assert!(process_start_time(me).is_some());
        let table = os::parent_table().expect("スナップショットが取れること");
        assert!(table.contains_key(&me));
    }
}
