// archive-7z Native Runtime Extension
//
// stdin から 1 行 1 JSON-RPC 2.0 リクエストを読み、stdout へ 1 行 1 レスポンスを返す
// （コアの extension.rs::NativeRuntime::call と対になるプロトコル。LSP 方式）。
// コアからの遅延起動（未起動なら start_native → call）を想定した単純な
// リクエスト・レスポンス・ループで、常駐サーバーとしての最適化は行わない。

use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};
use std::thread;
use std::path::Path;

fn main() {
    let stdin = io::stdin();
    // 応答の書き込みは 1 行単位で直列化する（複数スレッドから書くため）
    let stdout: Arc<Mutex<io::Stdout>> = Arc::new(Mutex::new(io::stdout()));

    // T118: リクエストごとにスレッドを立てて並列に処理する。コアは応答を `id` で対応付けるので
    // 順序は問わない（listEntries / readEntry は読み取り専用で共有状態を持たない）。
    // 同時リクエスト数はコア側のキュー並列数（サムネ 4 ワーカー等）で自然に抑えられる。
    let mut workers: Vec<thread::JoinHandle<()>> = Vec::new();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let req: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[archive-7z] JSON parse error: {e}");
                continue;
            }
        };

        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("").to_string();
        let params = req.get("params").cloned().unwrap_or(Value::Null);

        match method.as_str() {
            "initialize" => write_response(&stdout, &ok_response(id, json!({ "ok": true, "parallel": true }))),
            "shutdown" => {
                // 処理中のリクエストを待ってから応答して終了する
                for w in workers.drain(..) {
                    let _ = w.join();
                }
                write_response(&stdout, &ok_response(id, json!({ "ok": true })));
                break;
            }
            _ => {
                workers.retain(|w| !w.is_finished());
                let stdout = stdout.clone();
                workers.push(thread::spawn(move || {
                    let response = match method.as_str() {
                        "archive/listEntries" => match handle_list_entries(&params) {
                            Ok(v) => ok_response(id, v),
                            Err(e) => err_response(id, &e),
                        },
                        "archive/readEntry" => match handle_read_entry(&params) {
                            Ok(v) => ok_response(id, v),
                            Err(e) => err_response(id, &e),
                        },
                        other => err_response(id, &format!("未対応のメソッド: {other}")),
                    };
                    write_response(&stdout, &response);
                }));
            }
        }
    }
}

fn write_response(stdout: &Mutex<io::Stdout>, resp: &Value) {
    let mut line = serde_json::to_string(resp).unwrap_or_default();
    line.push('\n');
    let mut out = stdout.lock().unwrap_or_else(|e| e.into_inner());
    let _ = out.write_all(line.as_bytes());
    let _ = out.flush();
}

fn ok_response(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn err_response(id: Value, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": message } })
}

// コアの archive::ArchiveEntry と同じ JSON 形状（entryPath/size/mediaType/hasImage/hasVideo）
#[derive(serde::Serialize)]
struct ArchiveEntryOut {
    #[serde(rename = "entryPath")]
    entry_path: String,
    size: i64,
    #[serde(rename = "mediaType")]
    media_type: String,
    #[serde(rename = "hasImage")]
    has_image: bool,
    #[serde(rename = "hasVideo")]
    has_video: bool,
}

const IMAGE_EXTS: &[&str] = &["jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "avif"];
const VIDEO_EXTS: &[&str] = &["mp4", "mov", "avi", "mkv", "webm"];

fn classify(entry_path: &str) -> Option<&'static str> {
    let ext = Path::new(entry_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if IMAGE_EXTS.contains(&ext.as_str()) {
        Some("image")
    } else if VIDEO_EXTS.contains(&ext.as_str()) {
        Some("video")
    } else {
        None
    }
}

/// パスワード付きの書庫のときに返すエラー。本体はこの語で「パスワード付き」と見分ける（T256。zip・rar も同じ語）
const PASSWORD_REQUIRED: &str = "password_required";

/// ライブラリのエラーを返す文にする。パスワードが要る（名前まで隠した書庫を開いた・暗号化された中身を読んだ）なら password_required
fn error_text(e: sevenz_rust2::Error) -> String {
    match e {
        sevenz_rust2::Error::PasswordRequired | sevenz_rust2::Error::MaybeBadPassword(_) => PASSWORD_REQUIRED.to_string(),
        other => other.to_string(),
    }
}

/// 中身が暗号化されたブロック（AES）があるか。名前を隠していない書庫は一覧は読めるが、中身は読めない
fn has_encrypted_block(archive: &sevenz_rust2::Archive) -> bool {
    archive.blocks.iter().any(|b| {
        b.coders.iter().any(|c| c.encoder_method_id() == sevenz_rust2::EncoderMethod::ID_AES256_SHA256)
    })
}

fn handle_list_entries(params: &Value) -> Result<Value, String> {
    let path = params.get("path").and_then(|v| v.as_str()).ok_or("path が必要です")?;
    list_entries(path)
}

fn list_entries(path: &str) -> Result<Value, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    // 名前まで隠した書庫は、空のパスワードでは開けない（PasswordRequired）
    let archive = sevenz_rust2::Archive::read(&mut std::io::BufReader::new(file), &sevenz_rust2::Password::empty())
        .map_err(error_text)?;
    // 名前を隠していない書庫は一覧は読めるが、中身を読もうとして失敗する。展開した子がどれもサムネイルを作れなくなるので、
    // zip と同じく書庫ごと断る（T256）
    if has_encrypted_block(&archive) {
        return Err(PASSWORD_REQUIRED.to_string());
    }

    let mut out = Vec::new();
    for entry in &archive.files {
        if entry.is_directory() {
            continue;
        }
        let entry_path = entry.name().to_string();
        // macOS メタファイルをスキップ（archive.rs の ZIP 実装と同じ扱いに揃える）
        if entry_path.starts_with("__MACOSX/") || entry_path.ends_with("/.DS_Store") || entry_path == ".DS_Store" {
            continue;
        }
        let Some(media_type) = classify(&entry_path) else { continue };
        out.push(ArchiveEntryOut {
            entry_path,
            size: entry.size() as i64,
            media_type: media_type.to_string(),
            has_image: media_type == "image",
            has_video: media_type == "video",
        });
    }
    serde_json::to_value(out).map_err(|e| e.to_string())
}

fn handle_read_entry(params: &Value) -> Result<Value, String> {
    let path = params.get("path").and_then(|v| v.as_str()).ok_or("path が必要です")?;
    let entry_path = params.get("entryPath").and_then(|v| v.as_str()).ok_or("entryPath が必要です")?;

    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut reader = sevenz_rust2::ArchiveReader::new(std::io::BufReader::new(file), sevenz_rust2::Password::empty())
        .map_err(error_text)?;
    let bytes = reader.read_file(entry_path).map_err(error_text)?;

    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(Value::String(b64))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 試験用の 7z を書く。password が Some なら中身を AES で暗号化し、encrypt_header なら名前も隠す
    fn write_7z(name: &str, password: Option<&str>, encrypt_header: bool) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wc-7z-test-{}-{}", std::process::id(), name));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{name}.7z"));
        let file = std::fs::File::create(&path).unwrap();
        let mut w = sevenz_rust2::ArchiveWriter::new(file).unwrap();
        if let Some(pw) = password {
            w.set_content_methods(vec![
                sevenz_rust2::encoder_options::AesEncoderOptions::new(sevenz_rust2::Password::new(pw)).into(),
                sevenz_rust2::EncoderMethod::LZMA2.into(),
            ]);
            w.set_encrypt_header(encrypt_header);
        }
        let data: &[u8] = b"not really a png, only the name matters for listing";
        w.push_archive_entry(sevenz_rust2::ArchiveEntry::new_file("page001.png"), Some(data)).unwrap();
        w.finish().unwrap();
        path
    }

    #[test]
    fn plain_archive_is_listed() {
        let p = write_7z("plain", None, false);
        let v = list_entries(p.to_str().unwrap()).unwrap();
        assert_eq!(v.as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    /// 中身だけ暗号化（名前は見える）: 一覧は読めるが、書庫ごと password_required で断る
    #[test]
    fn encrypted_content_is_password_required() {
        let p = write_7z("content", Some("pw"), false);
        assert_eq!(list_entries(p.to_str().unwrap()).unwrap_err(), PASSWORD_REQUIRED);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }

    /// 名前まで隠した書庫: 開く段階で password_required
    #[test]
    fn encrypted_header_is_password_required() {
        let p = write_7z("header", Some("pw"), true);
        assert_eq!(list_entries(p.to_str().unwrap()).unwrap_err(), PASSWORD_REQUIRED);
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }
}
