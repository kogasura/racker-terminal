//! クリップボードの画像を PNG ファイルとして保存し、そのパスを返す Tauri command。
//!
//! ターミナルには文字しか入力できないので、スクリーンショットを Ctrl+V したときは
//! 画像をファイルに置き、代わりにパスを入力する (src/lib/clipboardPaste.ts)。
//! クリップボードの読み取りと PNG への変換は WebView 側が済ませてから渡してくる。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tauri::ipc::{InvokeBody, Request};
use tauri::{AppHandle, Manager};

/// 保存した画像を残しておく期間。
///
/// 貼ったパスは会話の途中で読み直されることがあるので、すぐには消さない。
/// 一方で画面の写しが溜まり続けるのも困るため、次に貼り付けたときに古いものを捨てる。
const KEEP: Duration = Duration::from_secs(7 * 24 * 60 * 60);

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

/// `dir` の PNG のうち、最終更新が `now` から `KEEP` より前のものを消す。
/// 消せないものは放っておく (次の貼り付けでまた試みる)。
fn prune_old_images(dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("png") {
            continue;
        }
        let modified = entry.metadata().and_then(|m| m.modified());
        let expired =
            modified.is_ok_and(|m| now.duration_since(m).is_ok_and(|elapsed| elapsed > KEEP));
        if expired {
            let _ = fs::remove_file(path);
        }
    }
}

/// PNG を `dir` に保存してパスを返す。
fn save_png(dir: &Path, png: &[u8], now: SystemTime) -> Result<PathBuf, String> {
    if !png.starts_with(PNG_SIGNATURE) {
        return Err("PNG ではないデータを受け取りました".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    prune_old_images(dir, now);

    let millis = now.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let path = dir.join(format!("paste-{millis}.png"));
    fs::write(&path, png).map_err(|e| e.to_string())?;
    Ok(path)
}

/// クリップボードの画像 (PNG のバイト列) を保存し、Windows パスを返す。
#[tauri::command(async)]
pub fn save_pasted_image(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(png) = request.body() else {
        return Err("画像はバイト列で渡してください".to_string());
    };
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("pasted-images");
    let path = save_png(&dir, png, SystemTime::now())?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// テストごとの作業フォルダ。抜けるときに消す。
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("racker-paste-{}", uuid::Uuid::new_v4())))
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn png() -> Vec<u8> {
        [PNG_SIGNATURE, b"body"].concat()
    }

    #[test]
    fn saves_png_creating_the_directory() {
        let dir = TempDir::new();
        let path = save_png(&dir.0, &png(), SystemTime::now()).unwrap();
        assert_eq!(path.parent(), Some(dir.0.as_path()));
        assert_eq!(path.extension().unwrap(), "png");
        assert_eq!(fs::read(path).unwrap(), png());
    }

    #[test]
    fn rejects_data_that_is_not_png() {
        let dir = TempDir::new();
        assert!(save_png(&dir.0, b"", SystemTime::now()).is_err());
        assert!(save_png(&dir.0, b"GIF89a", SystemTime::now()).is_err());
        assert!(!dir.0.exists());
    }

    #[test]
    fn drops_only_expired_png_on_save() {
        let dir = TempDir::new();
        let now = SystemTime::now();
        let old = save_png(&dir.0, &png(), now).unwrap();
        let other = dir.0.join("note.txt");
        fs::write(&other, "x").unwrap();

        // 期限内なら残る
        let hour = Duration::from_secs(60 * 60);
        save_png(&dir.0, &png(), now + KEEP - hour).unwrap();
        assert!(old.exists());

        // 期限を過ぎたら消える。PNG 以外には触らない
        let newest = save_png(&dir.0, &png(), now + KEEP + hour).unwrap();
        assert!(!old.exists());
        assert!(newest.exists());
        assert!(other.exists());
    }
}
