// ソリッドの 7z を、展開の途中の位置を覚えながら読む（T217）
//
// ソリッドの書庫（7-Zip の既定）は、1 つのブロックに多くのファイルをまとめて圧縮していて、目的のファイルより前を全部展開しないと
// 読めない。以前は readEntry のたびに先頭から展開し直していて、697MB・209 枚の書庫で 1 枚 1.2〜7 秒・全ページで 17 分かかった
// （ビューアーでページを送る・バーチャル展開した子のサムネイルを作るたびに、この時間がかかる）。
//
// ここでは、ブロックを展開する「読み手」を裏のスレッドで動かし続ける:
// - 読み手は展開したファイルを最近の分だけ覚えておく（CACHE_BUDGET。前のページへ戻るとき・順番が前後した依頼に使う）
// - 頼まれたファイルが読み手の今の位置より後ろなら、読み手がそこまで進むのを待つ（先頭から展開し直さない）
// - 頼まれたファイルが今の位置より前で、覚えてもいなければ、新しい読み手を先頭から走らせる（以前と同じ時間）
// - 読み手は頼まれた位置の先を READ_AHEAD 個まで読んでおき（ビューアーの次のページ）、IDLE の間だれにも頼まれなければ止まる

use std::collections::{HashMap, VecDeque};
use std::io::{BufReader, Read};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// 覚えておく展開済みのファイルの合計の上限
const CACHE_BUDGET: usize = 192 * 1024 * 1024;
/// 頼まれた位置の先を何個まで読んでおくか
const READ_AHEAD: usize = 2;
/// 読み手がだれにも頼まれずに待つ時間（過ぎたら止まる）
const IDLE: Duration = Duration::from_secs(15);

/// 書庫を見分ける（同じパスでも中身が変われば別のもの）
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
struct ArchiveKey {
    path: String,
    len: u64,
    modified: Option<std::time::SystemTime>,
}

type FileKey = (ArchiveKey, usize);

struct Cursor {
    id: u64,
    key: ArchiveKey,
    block: usize,
    /// 次に展開するファイルの番号（archive.files の添字）
    pos: usize,
    alive: bool,
}

#[derive(Default)]
struct State {
    cursors: Vec<Cursor>,
    next_cursor_id: u64,
    cache: HashMap<FileKey, Arc<Vec<u8>>>,
    /// 覚えた順（古いものから消す）
    order: VecDeque<FileKey>,
    cache_bytes: usize,
    /// 待っている依頼の数（待っている間は覚えた分から消さない）
    pending: HashMap<FileKey, usize>,
    /// ブロックごとの、頼まれた中でいちばん後ろのファイルの番号（読んでおく範囲を決める）
    max_wanted: HashMap<(ArchiveKey, usize), usize>,
    /// 読み手が失敗したときの理由（待っていた依頼に返す）
    errors: HashMap<FileKey, String>,
}

impl State {
    fn insert_cache(&mut self, k: FileKey, data: Arc<Vec<u8>>) {
        if self.cache.contains_key(&k) {
            return;
        }
        self.cache_bytes += data.len();
        self.cache.insert(k.clone(), data);
        self.order.push_back(k);
        self.evict();
    }

    fn evict(&mut self) {
        let mut kept = VecDeque::new();
        while self.cache_bytes > CACHE_BUDGET {
            let Some(k) = self.order.pop_front() else { break };
            if self.pending.contains_key(&k) {
                // 待っている依頼がある分は、渡すまで残す
                kept.push_back(k);
                continue;
            }
            if let Some(d) = self.cache.remove(&k) {
                self.cache_bytes -= d.len();
            }
        }
        while let Some(k) = kept.pop_back() {
            self.order.push_front(k);
        }
    }

    /// このブロックで、file_index まで進める（まだそこを過ぎていない）読み手がいるか
    fn reachable(&self, key: &ArchiveKey, block: usize, file_index: usize) -> bool {
        self.cursors.iter().any(|c| c.alive && &c.key == key && c.block == block && c.pos <= file_index)
    }

    /// このブロックで、pos 以降を待っている依頼があるか
    fn wanted_from(&self, key: &ArchiveKey, pos: usize, end: usize) -> bool {
        self.pending.keys().any(|(k, i)| k == key && *i >= pos && *i < end)
    }
}

struct Solid {
    state: Mutex<State>,
    changed: Condvar,
}

fn solid() -> &'static Solid {
    static S: OnceLock<Solid> = OnceLock::new();
    S.get_or_init(|| Solid { state: Mutex::new(State::default()), changed: Condvar::new() })
}

fn lock() -> MutexGuard<'static, State> {
    solid().state.lock().unwrap_or_else(|e| e.into_inner())
}

/// ブロックに入っているファイルの数（ライブラリの BlockDecoder が数える。Block の欄は公開されていない）
fn block_file_count(archive: &sevenz_rust2::Archive, block: usize) -> usize {
    let password = sevenz_rust2::Password::empty();
    let mut none = std::io::Cursor::new(Vec::<u8>::new());
    sevenz_rust2::BlockDecoder::new(1, block, archive, &password, &mut none).entry_count()
}

/// 1 つのファイルを読む。ソリッドのブロックに入っていれば、読み手の続きから読む
pub fn read_entry(path: &str, entry_path: &str) -> Result<Vec<u8>, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let key = ArchiveKey { path: path.to_string(), len: meta.len(), modified: meta.modified().ok() };
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let archive = sevenz_rust2::Archive::read(&mut BufReader::new(file), &sevenz_rust2::Password::empty())
        .map_err(crate::error_text)?;
    let file_index = archive
        .files
        .iter()
        .position(|f| f.name() == entry_path)
        .ok_or_else(|| sevenz_rust2::Error::FileNotFound.to_string())?;
    if !archive.files[file_index].has_stream {
        return Ok(Vec::new());
    }
    let block = archive.stream_map.file_block_index[file_index].ok_or("File has no associated block")?;
    if block_file_count(&archive, block) <= 1 {
        // ブロックにファイルが 1 つだけ（ソリッドでない書庫）なら、そのブロックだけ展開すれば済む
        let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
        let mut reader = sevenz_rust2::ArchiveReader::new(BufReader::new(file), sevenz_rust2::Password::empty())
            .map_err(crate::error_text)?;
        return reader.read_file(entry_path).map_err(crate::error_text);
    }
    read_solid(key, Arc::new(archive), block, file_index)
}

fn read_solid(key: ArchiveKey, archive: Arc<sevenz_rust2::Archive>, block: usize, file_index: usize) -> Result<Vec<u8>, String> {
    let fk: FileKey = (key.clone(), file_index);
    let mut st = lock();
    *st.pending.entry(fk.clone()).or_insert(0) += 1;
    let mw = st.max_wanted.entry((key.clone(), block)).or_insert(file_index);
    if *mw < file_index {
        *mw = file_index;
    }
    solid().changed.notify_all();
    let result = loop {
        if let Some(d) = st.cache.get(&fk) {
            break Ok(d.as_ref().clone());
        }
        if let Some(e) = st.errors.get(&fk) {
            break Err(e.clone());
        }
        if !st.reachable(&key, block, file_index) {
            // 前を過ぎてしまった・読み手がいない: 先頭から読む読み手を新しく走らせる
            let id = st.next_cursor_id;
            st.next_cursor_id += 1;
            let start = archive.stream_map.block_first_file_index[block];
            st.cursors.push(Cursor { id, key: key.clone(), block, pos: start, alive: true });
            let (k2, a2) = (key.clone(), archive.clone());
            std::thread::spawn(move || run_cursor(id, k2, a2, block));
        }
        st = solid().changed.wait(st).unwrap_or_else(|e| e.into_inner());
    };
    if let Some(n) = st.pending.get_mut(&fk) {
        *n -= 1;
        if *n == 0 {
            st.pending.remove(&fk);
            st.errors.remove(&fk);
        }
    }
    st.evict();
    result
}

/// 読み手: ブロックを先頭から展開し、展開したファイルを覚えて、待っている依頼に知らせる
fn run_cursor(id: u64, key: ArchiveKey, archive: Arc<sevenz_rust2::Archive>, block: usize) {
    let outcome = (|| -> Result<(), String> {
        let file = std::fs::File::open(&key.path).map_err(|e| e.to_string())?;
        let mut source = BufReader::new(file);
        let password = sevenz_rust2::Password::empty();
        let start = archive.stream_map.block_first_file_index[block];
        let end = start + block_file_count(&archive, block);
        let mut index = start;
        // ライブラリの ArchiveReader と同じく、PC のコアの数だけ使う（LZMA2 を複数スレッドで圧縮した書庫だけ効く）
        let threads = std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(1);
        let decoder = sevenz_rust2::BlockDecoder::new(threads, block, &archive, &password, &mut source);
        decoder
            .for_each_entries(&mut |_entry, reader: &mut dyn Read| {
                let mut data = Vec::new();
                reader.read_to_end(&mut data)?;
                let mut st = lock();
                st.insert_cache((key.clone(), index), Arc::new(data));
                index += 1;
                if let Some(c) = st.cursors.iter_mut().find(|c| c.id == id) {
                    c.pos = index;
                }
                solid().changed.notify_all();
                // 続けるか: 後ろを待っている依頼がある・頼まれた位置の先を読み終えていない → 続ける。
                // どちらでもなければ、頼まれるのを IDLE まで待つ
                let deadline = Instant::now() + IDLE;
                loop {
                    let ahead = st.max_wanted.get(&(key.clone(), block)).map(|m| index <= m + READ_AHEAD).unwrap_or(false);
                    if index >= end {
                        return Ok(false);
                    }
                    if ahead || st.wanted_from(&key, index, end) {
                        return Ok(true);
                    }
                    let now = Instant::now();
                    if now >= deadline {
                        return Ok(false);
                    }
                    st = solid().changed.wait_timeout(st, deadline - now).unwrap_or_else(|e| e.into_inner()).0;
                }
            })
            .map(|_| ())
            .map_err(crate::error_text)
    })();
    let mut st = lock();
    let pos = st.cursors.iter().find(|c| c.id == id).map(|c| c.pos).unwrap_or(0);
    st.cursors.retain(|c| c.id != id);
    if let Err(e) = outcome {
        // この読み手が受け持っていた（今の位置より後ろを待っていた）依頼に理由を返す。
        // ほかの読み手がそこへ進めるなら、そちらに任せる
        let failed: Vec<FileKey> = st
            .pending
            .keys()
            .filter(|(k, i)| k == &key && *i >= pos && !st.reachable(&key, block, *i))
            .cloned()
            .collect();
        for k in failed {
            st.errors.insert(k, e.clone());
        }
    }
    // 頼まれていたものが残っていなければ、このブロックの「いちばん後ろ」の記録も消す
    if !st.pending.keys().any(|(k, _)| k == &key) && !st.cursors.iter().any(|c| c.key == key && c.block == block) {
        st.max_wanted.remove(&(key.clone(), block));
    }
    solid().changed.notify_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ソリッドの試験用の 7z（中身はファイルごとに違うバイト列）
    fn write_solid(name: &str, count: usize) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wc-7z-solid-{}-{}", std::process::id(), name));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{name}.7z"));
        let file = std::fs::File::create(&path).unwrap();
        let mut w = sevenz_rust2::ArchiveWriter::new(file).unwrap();
        let entries: Vec<(sevenz_rust2::ArchiveEntry, Vec<u8>)> = (0..count)
            .map(|i| (sevenz_rust2::ArchiveEntry::new_file(&format!("p{i:03}.jpg")), body(i)))
            .collect();
        w.push_archive_entries(
            entries.iter().map(|(e, _)| e.clone()).collect(),
            entries.iter().map(|(_, d)| std::io::Cursor::new(d.clone()).into()).collect(),
        )
        .unwrap();
        w.finish().unwrap();
        path
    }

    fn body(i: usize) -> Vec<u8> {
        (0..4096 + i * 7).map(|n| ((n * 31 + i * 17) % 251) as u8).collect()
    }

    /// どの順で頼んでも（後ろへ・前へ・飛び飛び・同時に）、中身はそのファイルのもの
    #[test]
    fn reads_solid_entries_in_any_order() {
        let p = write_solid("order", 30);
        let ps = p.to_str().unwrap().to_string();
        {
            let file = std::fs::File::open(&p).unwrap();
            let a = sevenz_rust2::Archive::read(&mut BufReader::new(file), &sevenz_rust2::Password::empty()).unwrap();
            assert_eq!(a.blocks.len(), 1, "試験用の書庫はソリッド（ブロック 1 つ）");
        }
        for i in [0usize, 1, 2, 10, 29, 5, 6, 28, 0] {
            assert_eq!(read_entry(&ps, &format!("p{i:03}.jpg")).unwrap(), body(i), "p{i:03}");
        }
        let handles: Vec<_> = (0..30)
            .rev()
            .map(|i| {
                let ps = ps.clone();
                std::thread::spawn(move || (i, read_entry(&ps, &format!("p{i:03}.jpg")).unwrap()))
            })
            .collect();
        for h in handles {
            let (i, d) = h.join().unwrap();
            assert_eq!(d, body(i), "同時に頼んだ p{i:03}");
        }
        assert!(read_entry(&ps, "missing.jpg").is_err());
        let _ = std::fs::remove_dir_all(p.parent().unwrap());
    }
}
