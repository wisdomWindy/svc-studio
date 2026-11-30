mod bridge;
mod commands;
mod core;
mod error;
mod infra;

use std::path::PathBuf;
use std::sync::Arc;

use tauri::Manager;
use tracing_subscriber::EnvFilter;

use crate::core::runner::Runner;
use crate::core::scheduler::Scheduler;
use crate::infra::db::{now_iso, Db};

/// 首次启动把随包清单放进数据目录（不覆盖用户已导入的版本）。
/// 安装包内置了编码器/F0/声码器权重；首次启动复制到数据目录，用户不需要再下载。
fn seed_manifest(root: &std::path::Path) {
    let target = root.join("assets").join("manifest.json");
    if target.exists() {
        return;
    }
    let bundled = include_bytes!("../../assets/manifest.json");
    if let Err(err) = crate::infra::fs::atomic_write(&target, bundled) {
        tracing::warn!(%err, "seed manifest failed");
    }
}

pub struct AppPaths {
    pub data_root: PathBuf,
    pub db: Arc<Db>,
    pub runner: Arc<Runner>,
    pub scheduler: Scheduler,
    pub reconciled: Vec<String>,
    pub running: Arc<commands::train::RunningJobs>,
    /// 最近一次环境自检的结论；未跑过为 None。
    pub doctor: Arc<std::sync::Mutex<Option<core::gate::DoctorGate>>>,
    /// 数据集写操作互斥：同一项目同一时刻只允许一个分离/切片/质检…
    pub dataset_lock: Arc<core::dataset_lock::DatasetLock>,
    /// 最近一次自检里读到的显卡信息（名称、显存）。
    pub gpu: Arc<std::sync::Mutex<Option<(String, i64)>>>,
}

fn init_state() -> Result<AppPaths, String> {
    let root = error::data_root().map_err(|e| e.to_string())?;
    // 安装路径变更时，把旧目录里的数据搬到当前数据根（无声、可重复执行）
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let pointer = core::migrate::pointer_path(std::path::Path::new(&local));
        match core::migrate::migrate_if_needed(&root, &pointer) {
            Ok(moved) if !moved.is_empty() => {
                tracing::info!(moved = ?moved, "data migrated from previous root");
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(error = %e, "data migration skipped"),
        }
    }
    for dir in ["projects", "models", "assets", "logs", "tmp"] {
        std::fs::create_dir_all(root.join(dir)).map_err(|e| e.to_string())?;
    }
    seed_manifest(&root);
    let mut db = Db::open(&root.join("studio.db")).map_err(|e| e.to_string())?;
    db.migrate().map_err(|e| e.to_string())?;

    let reconciled = db
        .with(|c| core::repo::jobs::reconcile(c, &now_iso()))
        .map_err(|e| e.to_string())?;
    db.with(core::repo::models::mark_missing)
        .map_err(|e| e.to_string())?;

    Ok(AppPaths {
        data_root: root,
        db: Arc::new(db),
        runner: Arc::new(Runner::new()),
        scheduler: Scheduler::new(),
        running: Arc::new(commands::train::RunningJobs::default()),
        dataset_lock: Arc::new(core::dataset_lock::DatasetLock::new()),
        doctor: Arc::new(std::sync::Mutex::new(None)),
        gpu: Arc::new(std::sync::Mutex::new(None)),
        reconciled,
    })
}

fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    let mut builder = TrayIconBuilder::with_id("svc-studio-tray")
        .tooltip("SVC Studio")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// 关闭窗口 = 收进托盘，不杀任务（G4）。真正退出走托盘菜单的"退出"。
fn setup_close_to_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::WindowEvent;

    if let Some(window) = app.get_webview_window("main") {
        let handle = window.clone();
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = handle.hide();
            }
        });
    }
    Ok(())
}

/// 日志落盘：`<data_root>/logs/app.log`。
///
/// 应用是 windows 子系统（没有控制台），所以日志必须写文件；
/// 需要看实时输出时设 `SVCSTUDIO_LOG_STDOUT=1`（配合 `pnpm tauri dev` 用）。
#[derive(Clone)]
struct LogFile(std::sync::Arc<std::sync::Mutex<std::fs::File>>);

impl std::io::Write for LogFile {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if let Ok(mut file) = self.0.lock() {
            file.write_all(buf)?;
            file.flush()?;
        }
        if std::env::var("SVCSTUDIO_LOG_STDOUT").ok().as_deref() == Some("1") {
            let _ = std::io::stdout().write_all(buf);
        }
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if let Ok(mut file) = self.0.lock() {
            file.flush()?;
        }
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for LogFile {
    type Writer = LogFile;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

fn make_log_writer() -> LogFile {
    use std::io::Write as _;

    let dir = crate::error::data_root()
        .map(|root| root.join("logs"))
        .unwrap_or_else(|_| crate::infra::dataroot::tmp_dir().join("svcstudio-logs"));
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("app.log");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .or_else(|_| std::fs::File::create(&path))
        .unwrap_or_else(|_| {
            // 最后兜底：临时文件，至少不 panic
            let tmp = std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(|d| d.join("logs").join("app-boot.log")))
                .unwrap_or_else(|| std::path::PathBuf::from("app-boot.log"));
            let _ = std::fs::File::create(&tmp);
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&tmp)
                .expect("log file")
        });
    let mut file = file;
    let _ = writeln!(file, "---- app start ----");
    LogFile(std::sync::Arc::new(std::sync::Mutex::new(file)))
}

/// 崩溃也要留下证据：panic 写进 app.log（窗口子系统没有 stderr）。
fn install_panic_hook() {
    let dir = crate::error::data_root()
        .map(|root| root.join("logs"))
        .unwrap_or_else(|_| crate::infra::dataroot::tmp_dir());
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("app.log");
    std::panic::set_hook(Box::new(move |info| {
        use std::io::Write as _;
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            let _ = writeln!(file, "PANIC: {info}");
            if let Some(location) = info.location() {
                let _ = writeln!(file, "  at {}:{}", location.file(), location.line());
            }
            let _ = file.flush();
        }
    }));
}

pub fn svc_step(m: &str) {
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(
            std::env::current_exe()
                .ok()
                .and_then(|e| e.parent().map(|d| d.join("svcstudio-step.log")))
                .unwrap_or_else(|| std::path::PathBuf::from("svcstudio-step.log")),
        )
        .and_then(|mut f| std::io::Write::write_all(&mut f, format!("{m}\n").as_bytes()));
}

/// 把已有窗口抬到最上层（Windows 的前台锁会拒绝单纯 set_focus）。
///
/// 单实例回调里只 set_focus 是不够的：Windows 只允许「当前前台进程」主动抢焦点，
/// 被拦下的第二个实例不是前台进程，SetForegroundWindow 会被忽略，窗口停在后面。
/// 这里用 SetWindowPos 往返置顶 + BringWindowToTop 绕过前台锁，再补一次
/// SetForegroundWindow 让键盘焦点也过来。
#[cfg(windows)]
fn bring_window_to_front(window: &tauri::WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, FlashWindowEx, GetForegroundWindow, GetWindowThreadProcessId,
        SetForegroundWindow, SetWindowPos, ShowWindow, FLASHWINFO, FLASHW_ALL, FLASHW_TIMERNOFG,
        HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_RESTORE,
    };

    let Ok(handle) = window.hwnd() else {
        let _ = window.set_focus();
        return;
    };
    let hwnd = HWND(handle.0 as _);
    unsafe {
        let _ = ShowWindow(hwnd, SW_RESTORE);
        // 先置顶、再取消置顶：这个来回能把窗口可靠地抬到最上层，
        // 不依赖前台权限（纯 SetForegroundWindow 在后台进程里会被系统忽略）。
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let _ = SetWindowPos(
            hwnd,
            HWND_NOTOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW,
        );
        let _ = BringWindowToTop(hwnd);

        // Windows 的前台锁只允许「当前前台进程」抢焦点。第二个实例不是前台进程，
        // 直接 SetForegroundWindow 会被忽略——标准绕法是临时 AttachThreadInput
        // 到前台线程，抢到后再解除附加。
        let foreground = GetForegroundWindow();
        let mut foreground_pid = 0u32;
        let foreground_thread = GetWindowThreadProcessId(foreground, Some(&mut foreground_pid));
        let current_thread = GetCurrentThreadId();
        let attached = foreground_thread != 0
            && foreground_thread != current_thread
            && AttachThreadInput(current_thread, foreground_thread, true).as_bool();
        let _ = SetForegroundWindow(hwnd);
        let _ = BringWindowToTop(hwnd);
        if attached {
            let _ = AttachThreadInput(current_thread, foreground_thread, false);
        }

        // 还是没抢到（例如系统策略更严）：闪任务栏，让用户知道窗口在哪
        if GetForegroundWindow() != hwnd {
            let info = FLASHWINFO {
                cbSize: std::mem::size_of::<FLASHWINFO>() as u32,
                hwnd,
                dwFlags: FLASHW_ALL | FLASHW_TIMERNOFG,
                uCount: 3,
                dwTimeout: 0,
            };
            let _ = FlashWindowEx(&info);
        }
    }
    let _ = window.set_focus();
}

#[cfg(not(windows))]
fn bring_window_to_front(window: &tauri::WebviewWindow) {
    let _ = window.set_focus();
}
pub fn run() {
    svc_step("enter run");
    // WebView2 默认把缓存写 %LOCALAPPDATA%；改到安装目录，保证「不往 C 盘写文件」
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let data = dir.join("webview-data");
            if std::fs::create_dir_all(&data).is_ok() {
                std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data);
            }
        }
    }
    svc_step("enter run");

    // 启动期 panic 也要落盘：GUI 子系统下没有控制台，否则只能看到「闪退」
    std::panic::set_hook(Box::new(|info| {
        let path = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|d| d.join("svcstudio-panic.log")))
            .unwrap_or_else(|| std::path::PathBuf::from("svcstudio-panic.log"));
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut f| std::io::Write::write_all(&mut f, format!("{info}\n").as_bytes()));
    }));

    let log_writer = make_log_writer();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_target(false)
        .with_ansi(false)
        .with_writer(log_writer)
        .compact()
        .init();

    install_panic_hook();

    tauri::Builder::default()
        // 单实例必须**第一个**注册（官方要求）：第二次启动时不再开新进程，
        // 而是把已有窗口拉到**最上层**。否则会出现多个副本同时抢 GPU、写同一个数据库。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            svc_step("single-instance: 检测到已有实例，切到前台");
            if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                // 可能被最小化，也可能被「关闭即隐藏」到托盘
                let _ = window.unminimize();
                let _ = window.show();
                bring_window_to_front(&window);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            // 显式给窗口设置图标：不依赖 exe 资源与系统图标缓存，任务栏/标题栏一定是新图标
            if let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                if let Ok(img) = image::load_from_memory(include_bytes!("../icons/128x128@2x.png"))
                {
                    let rgba = img.to_rgba8();
                    let (w, h) = rgba.dimensions();
                    let icon = tauri::image::Image::new_owned(rgba.into_raw(), w, h);
                    let _ = window.set_icon(icon);
                }
            }
            svc_step("before init_state");
            let state = match init_state() {
                Ok(s) => s,
                Err(e) => {
                    svc_step(&format!("init_state ERR: {e}"));
                    return Err(e.into());
                }
            };
            svc_step("init_state ok");
            crate::commands::models::migrate_into_store(&state);
            tracing::info!(
                db = %state.db.path.display(),
                version = state.db.version,
                reconciled = state.reconciled.len(),
                "state ready"
            );
            app.manage(state);
            setup_tray(app)?;
            setup_close_to_tray(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::bootstrap::bootstrap,
            commands::bootstrap::ping,
            commands::projects::create_project,
            commands::projects::list_projects,
            commands::projects::get_project,
            commands::projects::delete_project,
            commands::projects::project_open_dir,
            commands::jobs::list_jobs,
            commands::jobs::delete_jobs,
            commands::jobs::get_job,
            commands::jobs::job_events,
            commands::jobs::jobs_summary,
            commands::jobs::cancel_job,
            commands::jobs::job_open_output,
            commands::jobs::job_open_folder,
            commands::job_retry::retry_job,
            commands::models::list_models,
            commands::models::get_model,
            commands::models::default_model,
            commands::models::set_default_model,
            commands::models::delete_model,
            commands::datasets::list_datasets,
            commands::settings::get_settings,
            commands::settings::set_setting,
            commands::settings::consents_status,
            commands::runtime_setup::runtime_setup_status,
            commands::runtime_setup::install_runtime_from_zip,
            commands::runtime_download::install_runtime_from_release,
            commands::weights::download_missing_weights,
            commands::weights::missing_weights,
            commands::settings::accept_consents,
            commands::assets::assets_manifest,
            commands::assets::import_asset_dir,
            commands::doctor::doctor_report,
            commands::doctor::doctor_cached,
            commands::perf::save_probe_result,
            commands::diagnostics::export_diagnostics,
            commands::dataset::dataset_scan,
            commands::dataset::dataset_bandwidth,
            commands::models::model_compat,
        commands::train::train_base_info,
            commands::dataset::dataset_state,
            commands::dataset::dataset_busy,
            commands::dataset::dataset_import,
            commands::dataset::dataset_prepare,
        commands::dataset::dataset_clean_models,
        commands::dataset::dataset_clean_models_status,
            commands::dataset::dataset_qc,
            commands::dataset::dataset_slice,
            commands::dataset::dataset_resample,
            commands::preprocess::preprocess_start,
            commands::preprocess::preprocess_manifest,
            commands::preprocess::dataset_qc_verdict,
            commands::preprocess::config_assert,
            commands::train::train_recommend,
            commands::train::train_start,
            commands::train::train_reset,
            commands::train::train_stop,
            commands::train::train_checkpoints,
            commands::train::train_aux,
            commands::train::gpu_busy,
            commands::models::register_model,
            commands::model_tools::model_compress,
            commands::model_tools::model_onnx,
            commands::model_tools::mix_preview,
            commands::inference::infer_start,
            commands::inference::infer_batches,
            commands::inference::infer_batch_report,
            commands::inference::model_check,
            commands::inference::import_model_upload,
            commands::runner::run_diagnostics
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod single_instance_tests {
    /// 源码级守卫：单实例插件必须注册，且必须是**第一个** plugin。
    ///
    /// 真实问题：不注册时重复双击会开多个副本，各自抢 GPU、同时写同一个
    /// studio.db，任务状态互相覆盖。Tauri 要求 single-instance 先于其它插件
    /// 注册（否则第二个实例可能已经初始化了窗口/状态才被拦下）。
    const SRC: &str = include_str!("lib.rs");

    #[test]
    fn single_instance_plugin_is_registered() {
        assert!(
            SRC.contains("tauri_plugin_single_instance::init"),
            "必须注册单实例插件，否则会同时跑多个软件副本"
        );
    }

    #[test]
    fn single_instance_plugin_comes_first() {
        let single = SRC.find("tauri_plugin_single_instance::init").expect("缺少单实例插件");
        for other in ["tauri_plugin_dialog::init", "tauri_plugin_updater::Builder"] {
            let pos = SRC.find(other).expect("缺少插件");
            assert!(single < pos, "单实例插件必须第一个注册（现在排在 {other} 之后）");
        }
    }

    #[test]
    fn second_instance_brings_window_to_front() {
        // 第二个实例被拦下时要把已有窗口抬到最上层，否则用户以为没反应
        let idx = SRC.find("tauri_plugin_single_instance::init").expect("缺少单实例插件");
        let end = SRC[idx..]
            .find(".plugin(tauri_plugin_dialog::init())")
            .map(|p| idx + p)
            .unwrap_or(SRC.len());
        let callback = &SRC[idx..end];
        assert!(callback.contains("get_webview_window"), "应获取主窗口");
        assert!(
            callback.contains("bring_window_to_front"),
            "必须调用置顶逻辑（只 set_focus 在 Windows 上会被前台锁忽略）"
        );
    }

    #[test]
    fn bring_to_front_bypasses_windows_foreground_lock() {
        // 纯 SetForegroundWindow 在后台进程里会被忽略：必须配合 SetWindowPos 往返置顶
        assert!(SRC.contains("SetForegroundWindow"), "应请求前台焦点");
        assert!(SRC.contains("HWND_TOPMOST"), "应先把窗口置顶");
        assert!(SRC.contains("HWND_NOTOPMOST"), "置顶后要恢复为普通层级");
        assert!(SRC.contains("BringWindowToTop"), "应把窗口提到 Z 序最上");
        assert!(
            SRC.contains("AttachThreadInput"),
            "必须临时附加到前台线程，否则 SetForegroundWindow 会被前台锁忽略"
        );
    }
}
