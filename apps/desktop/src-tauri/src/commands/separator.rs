//! 分离模型（MDX23C / BS-RoFormer）的可用性检查与按需下载。
//!
//! 1.0.18 起模型改由运行时下发，但旧版运行时（≤1.0.19）里没有这两个权重，
//! 升级后如果不补下载，分离会静默回退 Demucs，用户只觉得"音质变差"。
//! 这里提供状态查询 + 按需补下载（约 1.0GB），不动整个运行时。

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::error::AppResult;
use crate::AppPaths;

const MDX_FILE: &str = "MDX23C-8KFFT-InstVoc_HQ.ckpt";
const ROFORMER_FILE: &str = "model_bs_roformer_ep_368_sdr_12.9628.ckpt";
const MDX_BYTES: u64 = 448_101_203;
const ROFORMER_BYTES: u64 = 639_317_465;

const MDX_URLS: &[&str] = &[
    "https://github.com/wisdomWindy/svc-studio/releases/download/assets-separator/MDX23C-8KFFT-InstVoc_HQ.ckpt",
];
const ROFORMER_URLS: &[&str] = &[
    "https://hf-mirror.com/Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit/model_bs_roformer_ep_368_sdr_12.9628.ckpt",
    "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit/model_bs_roformer_ep_368_sdr_12.9628.ckpt",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SeparatorStatus {
    pub present: bool,
    pub dir: String,
    pub bytes: u64,
    /// 缺失（或大小不足）的文件名。
    pub missing: Vec<String>,
}

fn file_ok(dir: &Path, name: &str, expect: u64) -> bool {
    std::fs::metadata(dir.join(name))
        .map(|m| m.len() >= expect * 95 / 100)
        .unwrap_or(false)
}

/// 检查某个目录里 MDX23C + RoFormer 是否齐全（≥ 发布体积 95%）。
pub fn inspect(dir: &Path) -> SeparatorStatus {
    let mut missing = Vec::new();
    let mut bytes = 0u64;
    for (name, expect) in [(MDX_FILE, MDX_BYTES), (ROFORMER_FILE, ROFORMER_BYTES)] {
        let len = std::fs::metadata(dir.join(name))
            .map(|m| m.len())
            .unwrap_or(0);
        if file_ok(dir, name, expect) {
            bytes += len;
        } else {
            missing.push(name.to_string());
        }
    }
    SeparatorStatus {
        present: missing.is_empty(),
        dir: dir.to_string_lossy().to_string(),
        bytes,
        missing,
    }
}

fn separator_dir(data_root: &Path) -> PathBuf {
    data_root.join("runtime").join("separator")
}

/// 分离模型状态：优先数据目录下的 runtime/separator，其次安装目录里旧版随包模型。
#[tauri::command]
pub fn separator_models_status(state: State<'_, AppPaths>) -> SeparatorStatus {
    let dir = separator_dir(&state.data_root);
    let status = inspect(&dir);
    if status.present {
        return status;
    }
    let fallback = crate::core::runtime::resolve_separator_dir();
    if fallback != dir {
        let alt = inspect(&fallback);
        if alt.present {
            return alt;
        }
    }
    status
}

struct SeparatorInstallState {
    running: bool,
    stage: String,
    file: Option<String>,
    bytes: u64,
    total: u64,
    message: Option<String>,
}

impl Default for SeparatorInstallState {
    fn default() -> Self {
        Self {
            running: false,
            stage: String::new(),
            file: None,
            bytes: 0,
            total: 0,
            message: None,
        }
    }
}

fn separator_state() -> &'static std::sync::Mutex<SeparatorInstallState> {
    static STATE: std::sync::OnceLock<std::sync::Mutex<SeparatorInstallState>> =
        std::sync::OnceLock::new();
    STATE.get_or_init(|| std::sync::Mutex::new(SeparatorInstallState::default()))
}

fn emit_separator_progress(app: &AppHandle, payload: serde_json::Value) {
    let stage = payload
        .get("stage")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Ok(mut s) = separator_state().lock() {
        match stage.as_str() {
            "done" => {
                s.running = false;
                s.stage = "done".to_string();
                s.bytes = s.total;
                s.message = None;
            }
            "error" => {
                s.running = false;
                s.stage = "error".to_string();
                s.message = payload
                    .get("message")
                    .and_then(|v| v.as_str())
                    .map(String::from);
            }
            other => {
                s.running = true;
                s.stage = other.to_string();
                s.file = payload
                    .get("file")
                    .and_then(|v| v.as_str())
                    .map(String::from);
                s.bytes = payload.get("bytes").and_then(|v| v.as_u64()).unwrap_or(0);
                s.total = payload.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
            }
        }
    }
    let _ = app.emit("separator-progress", payload);
}

/// 页面切回来时恢复分离模型下载进度。
#[tauri::command]
pub fn separator_install_status() -> serde_json::Value {
    match separator_state().lock() {
        Ok(s) => serde_json::json!({
            "running": s.running,
            "stage": s.stage,
            "file": s.file,
            "bytes": s.bytes,
            "total": s.total,
            "message": s.message,
        }),
        Err(_) => serde_json::json!({ "running": false, "stage": "", "bytes": 0, "total": 0 }),
    }
}

fn emit_error(app: &AppHandle, message: impl Into<String>) {
    emit_separator_progress(
        app,
        serde_json::json!({ "stage": "error", "message": message.into() }),
    );
}

fn fetch(app: &AppHandle, urls: &[&str], dir: &Path, file: &str, expect: u64) -> bool {
    let dest = dir.join(file);
    let existing = dest.metadata().map(|m| m.len()).unwrap_or(0);
    if existing >= expect * 95 / 100 {
        return true;
    }
    let resume = existing > 0 && existing < expect;
    for url in urls {
        let target = dest.clone();
        let url = (*url).to_string();
        let worker = std::thread::spawn(move || {
            crate::commands::runtime_download::curl_once(&url, &target, resume)
        });
        loop {
            if worker.is_finished() {
                break;
            }
            let got = dest.metadata().map(|m| m.len()).unwrap_or(0);
            emit_separator_progress(
                app,
                serde_json::json!({ "stage": "downloading", "file": file, "bytes": got, "total": expect }),
            );
            std::thread::sleep(Duration::from_millis(500));
        }
        let ok = matches!(worker.join(), Ok(Ok(true)));
        if ok && file_ok(dir, file, expect) {
            return true;
        }
        let _ = std::fs::remove_file(&dest);
    }
    false
}

/// 补下载缺失的分离模型到 `<数据目录>/runtime/separator`，进度走 `separator-progress`。
#[tauri::command]
pub async fn install_separator_models(app: AppHandle, state: State<'_, AppPaths>) -> AppResult<()> {
    if separator_state().lock().map(|s| s.running).unwrap_or(false) {
        return Ok(());
    }
    let dir = separator_dir(&state.data_root);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            emit_error(&handle, format!("无法创建分离模型目录：{e}"));
            return;
        }
        emit_separator_progress(
            &handle,
            serde_json::json!({ "stage": "downloading", "file": MDX_FILE, "bytes": 0, "total": MDX_BYTES }),
        );
        if !fetch(&handle, MDX_URLS, &dir, MDX_FILE, MDX_BYTES) {
            emit_error(&handle, format!("{MDX_FILE} 下载失败（网络或镜像不可用）"));
            return;
        }
        if !fetch(&handle, ROFORMER_URLS, &dir, ROFORMER_FILE, ROFORMER_BYTES) {
            emit_error(
                &handle,
                format!("{ROFORMER_FILE} 下载失败（网络或镜像不可用）"),
            );
            return;
        }
        let status = inspect(&dir);
        emit_separator_progress(
            &handle,
            serde_json::json!({ "stage": "done", "bytes": status.bytes, "total": status.bytes, "present": status.present }),
        );
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::inspect;
    use std::path::Path;

    fn touch(dir: &Path, name: &str, len: u64) {
        std::fs::create_dir_all(dir).unwrap();
        let f = std::fs::File::create(dir.join(name)).unwrap();
        f.set_len(len).unwrap();
    }

    #[test]
    fn inspect_reports_missing_when_empty() {
        let dir = std::env::temp_dir().join(format!("svcsep-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let status = inspect(&dir);
        assert!(!status.present);
        assert_eq!(status.missing.len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_accepts_files_at_published_size() {
        let dir = std::env::temp_dir().join(format!("svcsep-{}", uuid::Uuid::now_v7().simple()));
        touch(&dir, "MDX23C-8KFFT-InstVoc_HQ.ckpt", 448_101_203);
        touch(
            &dir,
            "model_bs_roformer_ep_368_sdr_12.9628.ckpt",
            639_317_465,
        );
        let status = inspect(&dir);
        assert!(status.present, "{:?}", status.missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn inspect_rejects_truncated_download() {
        let dir = std::env::temp_dir().join(format!("svcsep-{}", uuid::Uuid::now_v7().simple()));
        touch(&dir, "MDX23C-8KFFT-InstVoc_HQ.ckpt", 448_101_203);
        touch(&dir, "model_bs_roformer_ep_368_sdr_12.9628.ckpt", 10);
        let status = inspect(&dir);
        assert!(!status.present);
        assert_eq!(
            status.missing,
            vec!["model_bs_roformer_ep_368_sdr_12.9628.ckpt"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
