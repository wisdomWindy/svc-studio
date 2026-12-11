use serde::Serialize;
use std::path::PathBuf;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NextAction {
    pub label: String,
    pub deeplink: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
#[allow(dead_code)] // 四档严重级是 spec §11 的完整契约，当前只用到两档
pub enum Severity {
    Blocking,
    Recoverable,
    Warning,
    Fatal,
}

/// 错误对象契约见 spec §11：现象 / 原因 / 下一步，前端不得自行拼文案。
/// 用 `Box` 传递，避免 `Result<T, AppError>` 因错误体过大被 clippy 判为大错误。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppError {
    pub code: String,
    pub severity: Severity,
    pub message: String,
    pub cause: String,
    pub next_action: NextAction,
    pub detail: Option<String>,
    pub retriable: bool,
}

impl AppError {
    pub fn new(code: &str, message: impl Into<String>, cause: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            severity: Severity::Fatal,
            message: message.into(),
            cause: cause.into(),
            next_action: NextAction {
                label: "重试".to_string(),
                deeplink: None,
            },
            detail: None,
            retriable: true,
        }
    }

    pub fn io(context: &str, err: std::io::Error) -> Self {
        Self {
            code: "SVC-7001".to_string(),
            severity: Severity::Blocking,
            message: format!("无法访问 {context}"),
            cause: err.to_string(),
            next_action: NextAction {
                label: "更换目录".to_string(),
                deeplink: Some("/settings".to_string()),
            },
            detail: None,
            retriable: false,
        }
    }
}

impl From<std::io::Error> for Box<AppError> {
    fn from(err: std::io::Error) -> Self {
        Box::new(AppError::io("文件系统", err))
    }
}

impl From<rusqlite::Error> for Box<AppError> {
    fn from(err: rusqlite::Error) -> Self {
        Box::new(AppError {
            code: "SVC-7003".to_string(),
            severity: Severity::Fatal,
            message: "数据库操作失败".to_string(),
            cause: err.to_string(),
            next_action: NextAction {
                label: "重试".to_string(),
                deeplink: None,
            },
            detail: None,
            retriable: true,
        })
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {} — {}", self.code, self.message, self.cause)
    }
}

impl std::error::Error for AppError {}

pub type AppResult<T> = Result<T, Box<AppError>>;

/// 数据根：%USERPROFILE%\SVCStudio（项目、模型、资产、日志、临时目录）。
pub fn data_root() -> AppResult<PathBuf> {
    let home = std::env::var("USERPROFILE").map_err(|_| {
        Box::new(AppError::new(
            "SVC-7001",
            "无法确定用户目录",
            "USERPROFILE 未设置",
        ))
    })?;
    let env_value = std::env::var(crate::infra::dataroot::DATA_ROOT_ENV).ok();
    let pointer = crate::infra::dataroot::read_pointer();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf));

    // 开发布局（cargo 产物在 apps/desktop/src-tauri/target/<profile>）：向上找同时有
    // runtime/python.exe 与 pretrain/ 的仓库根，避免开发时数据跑到 target 里。
    if let Some(dir) = exe_dir.as_deref() {
        if matches!(
            dir.file_name().and_then(|n| n.to_str()),
            Some("debug" | "release")
        ) {
            let mut cursor = dir.parent();
            for _ in 0..5 {
                let Some(candidate) = cursor else { break };
                if candidate.join("runtime").join("python.exe").is_file()
                    && candidate.join("pretrain").is_dir()
                {
                    return Ok(candidate.to_path_buf());
                }
                cursor = candidate.parent();
            }
        }
    }

    // 安装目录内已有可用的 data/（含 studio.db）时，直接用它，避免路径推断跑偏
    if let Some(dir) = exe_dir.as_deref() {
        let candidate = dir.join("data");
        if candidate.join("studio.db").is_file() {
            return Ok(candidate);
        }
    }

    let install_dir = exe_dir;
    let picked = crate::infra::dataroot::pick_data_root_with(
        env_value.as_deref(),
        pointer.as_deref(),
        &PathBuf::from(home),
        install_dir.as_deref(),
    );

    // 上次卸载把 data/ 移到了安装目录同级（<install>-data），重新安装后搬回来。
    if let Some(install) = install_dir.as_deref() {
        let inside = install.join("data");
        if !inside.exists() {
            if let (Some(parent), Some(name)) = (install.parent(), install.file_name()) {
                let mut sibling = std::ffi::OsString::from(name);
                sibling.push("-data");
                let outside = parent.join(sibling);
                if outside.is_dir() {
                    let _ = std::fs::create_dir_all(install);
                    match std::fs::rename(&outside, &inside) {
                        Ok(()) => tracing::info!(
                            from = %outside.display(),
                            to = %inside.display(),
                            "已把卸载时保留的数据搬回安装目录"
                        ),
                        Err(e) => tracing::warn!("数据搬回失败：{e}"),
                    }
                }
            }
        }
    }

    Ok(picked)
}
