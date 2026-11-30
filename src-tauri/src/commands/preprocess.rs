//! 预处理命令：启动三步链路（后台作业）、读取 manifest、配置断言。

use std::path::PathBuf;
use std::sync::Arc;

use rusqlite::OptionalExtension;
use serde_json::Value;
use tauri::State;

use crate::core::ids::{job_id, run_id};
use crate::core::repo::{jobs, projects};
use crate::core::runtime::resolve_upstream_dir;
use crate::core::worker_cli::run_cli;
use crate::error::{AppError, AppResult};
use crate::infra::db::{now_iso, Db};
use crate::AppPaths;

fn project_root(state: &AppPaths, project_id: &str) -> AppResult<PathBuf> {
    let project = state
        .db
        .with(|c| projects::get(c, project_id))?
        .ok_or_else(|| {
            Box::new(AppError::new(
                "SVC-7004",
                "项目不存在",
                project_id.to_string(),
            ))
        })?;
    Ok(PathBuf::from(project.root_path))
}

fn latest_dataset(state: &AppPaths, project_id: &str) -> AppResult<String> {
    state.db.with(|c| {
        c.query_row(
            "SELECT id FROM datasets WHERE project_id = ?1 ORDER BY version DESC LIMIT 1",
            [project_id],
            |r| r.get::<_, String>(0),
        )
        .map_err(|_| {
            Box::new(AppError::new(
                "SVC-3002",
                "还没有数据集，先完成质检",
                "preprocess 需要 dataset/44k 的产物",
            ))
        })
    })
}

fn has_active_job(state: &AppPaths, project_id: &str) -> AppResult<bool> {
    state.db.with(|c| {
        let count: i64 = c.query_row(
            "SELECT count(*) FROM jobs WHERE project_id = ?1 AND status IN ('queued','running','stopping')",
            [project_id],
            |r| r.get(0),
        )?;
        Ok(count > 0)
    })
}

fn record_failure(db: &Arc<Db>, job: &str, code: &str, message: &str) {
    let now = now_iso();
    let _ = db.with(|c| {
        jobs::append_event(
            c,
            job,
            &jobs::NewJobEvent {
                level: "error",
                code: Some(code),
                message,
                data_json: None,
                ts: &now,
            },
        )
    });
    let _ = db.with(|c| jobs::set_status(c, job, "failed", Some(code), &now));
}

// 预处理选项较多（编码器 / F0 / TINY / 响度嵌入 / 响度匹配 / 进程数），
// 逐项传参比嵌套对象更贴合 Tauri 的 camelCase 调用约定，故显式允许参数数量。
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn preprocess_start(
    state: State<'_, AppPaths>,
    project_id: String,
    use_diff: Option<bool>,
    vol_aug: Option<bool>,
    num_processes: Option<i64>,
    tiny: Option<bool>,
    loudness_match: Option<bool>,
    encoder: Option<String>,
    f0: Option<String>,
) -> AppResult<String> {
    preprocess_start_impl(
        &state,
        project_id,
        use_diff,
        vol_aug,
        num_processes,
        tiny,
        loudness_match,
        encoder,
        f0,
    )
}

/// 内部实现：不依赖 tauri State，供重试调度直接调用。
#[allow(clippy::too_many_arguments)]
pub(crate) fn preprocess_start_impl(
    state: &AppPaths,
    project_id: String,
    use_diff: Option<bool>,
    vol_aug: Option<bool>,
    num_processes: Option<i64>,
    tiny: Option<bool>,
    loudness_match: Option<bool>,
    encoder_override: Option<String>,
    f0_override: Option<String>,
) -> AppResult<String> {
    crate::core::gate::require_from(&state.doctor)?;
    let root = project_root(state, &project_id)?;
    let dataset_id = latest_dataset(state, &project_id)?;
    // C5：QC 阻断项未清零不允许进入预处理。
    let verdict = dataset_qc_verdict_inner(state, &dataset_id)?;
    match verdict {
        None => {
            return Err(Box::new(AppError::new(
                "SVC-3003",
                "数据集还没有质检报告",
                "先在数据集页运行 QC，阻断项清零后再预处理",
            )))
        }
        Some(v) if !v.0 => {
            return Err(Box::new(AppError::new(
                "SVC-3003",
                "数据集质检未通过",
                format!("阻断项 {} 个；先在数据集页修复", v.1),
            )))
        }
        Some(_) => {}
    }
    if has_active_job(state, &project_id)? {
        return Err(Box::new(AppError::new(
            "SVC-7004",
            "该项目还有未结束的任务",
            "等它结束或先取消，避免同时写同一份产物",
        )));
    }

    let project = state
        .db
        .with(|c| projects::get(c, &project_id))?
        .expect("已校验存在");
    let upstream = resolve_upstream_dir();
    if !upstream.join("resample.py").is_file() {
        return Err(Box::new(AppError::new(
            "SVC-1001",
            "找不到上游源码",
            format!(
                "{} 缺少 resample.py（开发期在 vendor/，发布期在 resources/upstream）",
                upstream.display()
            ),
        )));
    }

    let job = job_id();
    let run = run_id();
    let now = now_iso();
    let use_diff = use_diff.unwrap_or(false);
    // TINY 依赖音量特征（config_tiny 里 vol_embedding=true），必须顺带开响度嵌入
    let tiny = tiny.unwrap_or(false);
    let vol_aug = vol_aug.unwrap_or(false) || tiny;
    // 响度匹配默认关：refine 已统一到 -20 dBFS，两套归一化叠加会让音量忽大忽小
    let loudness_match = loudness_match.unwrap_or(false);
    // 编码器/f0 可覆盖项目默认值（预处理参数链路：UI → 任务元数据 → worker argv）
    let encoder = encoder_override
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| project.speech_encoder.clone());
    let f0 = f0_override
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| project.f0_predictor.clone());
    // 进程数默认 1：4.8.1 的 preprocess_hubert_f0 每个进程都会把编码器加载进 GPU，
    // 显存不足时会崩。显式指定时按 1..=4 生效（4.8.1 对 12G 显存也建议 2）。
    let procs = num_processes.unwrap_or(1).clamp(1, 4);

    state.db.with(|c| {
        jobs::create(
            c,
            &job,
            "preprocess",
            Some(&project_id),
            &serde_json::json!({
                "useDiff": use_diff,
                "volAug": vol_aug,
                "tiny": tiny,
                "loudnessMatch": loudness_match,
                "numProcesses": procs,
                "encoder": encoder,
                "f0": f0,
            })
            .to_string(),
            &now,
        )?;
        jobs::set_status(c, &job, "running", None, &now)?;
        jobs::append_event(
            c,
            &job,
            &jobs::NewJobEvent {
                level: "info",
                code: None,
                message: "开始预处理（resample → flist_config → hubert_f0）",
                data_json: None,
                ts: &now,
            },
        )?;
        Ok(())
    })?;

    let scheduler = state.scheduler.clone();
    let db = state.db.clone();
    let running = state.running.clone();
    let manifest_path = root
        .join("reports")
        .join("preprocess_manifest.json")
        .to_string_lossy()
        .to_string();
    let project_for_task = project_id.clone();

    let job_for_task = job.clone();
    let run_for_task = run.clone();
    let dataset_for_task = dataset_id.clone();
    let root_for_task = root.clone();

    tauri::async_runtime::spawn(async move {
        let _gpu = scheduler.acquire().await;
        // 旧运行时（不随应用版本重新下载）里的 worker 可能还没有 --events；
        // 先探测一下，不支持就退回旧调用方式，别让预处理直接 argparse 报错。
        let events = crate::core::worker_cli::supports_flag(
            &["preprocess", "--help"],
            "--events",
        )
        .await;

        let args = vec![
            "preprocess".to_string(),
            "--project".to_string(),
            root_for_task.to_string_lossy().to_string(),
            "--upstream".to_string(),
            upstream.to_string_lossy().to_string(),
            "--encoder".to_string(),
            encoder,
            "--f0".to_string(),
            f0,
            "--num-processes".to_string(),
            procs.to_string(),
            "--manifest".to_string(),
            manifest_path.clone(),
        ];
        let mut args = args;
        if events {
            args.push("--events".to_string());
        }
        if use_diff {
            args.push("--use-diff".to_string());
        }
        if vol_aug {
            args.push("--vol-aug".to_string());
        }
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();

        // 新运行时：worker 用 --events 逐行推进度，按阶段折算成整条链路的百分比。
        // 旧运行时（升级应用不会重下 3.6GB 运行时，worker 里还没有 --events）：
        // 由 Rust 自己盯产物数量，同样能给出连续进度，而不是一直 0%。
        let progress_db = db.clone();
        let progress_job = job_for_task.clone();
        let on_progress: std::sync::Arc<dyn Fn(&Value) + Send + Sync> =
            std::sync::Arc::new(move |event: &Value| {
                let stage = event.get("stage").and_then(Value::as_str).unwrap_or_default();
                let step = event.get("step").and_then(Value::as_u64).unwrap_or(0);
                let total = event.get("total").and_then(Value::as_u64).unwrap_or(0);
                let Some(ratio) = stage_ratio(stage, step, total) else {
                    return;
                };
                let _ = progress_db.with(|c| {
                    jobs::set_progress(
                        c,
                        &progress_job,
                        ratio,
                        Some(step as i64),
                        Some(total as i64),
                    )
                });
            });
        let watcher = (!events).then(|| {
            spawn_product_watcher(
                root_for_task.clone(),
                db.clone(),
                job_for_task.clone(),
            )
        });

        // 预处理不做超时判定：跑多久等多久；用户可随时取消（杀进程树）
        let cancel_rx = running.register(&job_for_task);
        let result = crate::core::worker_cli::run_cli_cancellable_with_progress(
            &arg_refs,
            cancel_rx,
            on_progress,
        )
        .await;
        if let Some(watcher) = watcher {
            watcher.stop();
        }
        if let Ok((_, _, true)) = &result {
            let now = now_iso();
            let _ = db.with(|c| {
                jobs::append_event(
                    c,
                    &job_for_task,
                    &jobs::NewJobEvent {
                        level: "info",
                        code: None,
                        message: "用户取消预处理，已终止 worker 进程树",
                        data_json: None,
                        ts: &now,
                    },
                )?;
                jobs::set_status(c, &job_for_task, "cancelled", None, &now)
            });
            return;
        }
        running.unregister(&job_for_task);
        let now = now_iso();

        match result {
            Ok((value, code, _)) => {
                let passed = value
                    .get("passed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let diffs = value
                    .get("diffs")
                    .and_then(Value::as_array)
                    .map(|a| a.len())
                    .unwrap_or(0);
                let counts = value.get("counts").cloned().unwrap_or(Value::Null);

                let _ = db.with(|c| {
                    c.execute(
                        "INSERT INTO preprocess_runs
                         (id,project_id,dataset_id,speech_encoder,f0_predictor,use_diff,vol_aug,num_processes,status,manifest_path,started_at,finished_at)
                         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
                        rusqlite::params![
                            run_for_task,
                            project_for_task,
                            dataset_for_task,
                            value.get("params").and_then(|p| p.get("speechEncoder")).and_then(Value::as_str).unwrap_or(""),
                            value.get("params").and_then(|p| p.get("f0Predictor")).and_then(Value::as_str).unwrap_or(""),
                            i64::from(use_diff),
                            i64::from(vol_aug),
                            procs,
                            if passed { "succeeded" } else { "failed" },
                            manifest_path,
                            now,
                            now
                        ],
                    )?;
                    Ok(())
                });

                let _ = db.with(|c| {
                    jobs::append_event(
                        c,
                        &job_for_task,
                        &jobs::NewJobEvent {
                            level: if passed { "info" } else { "error" },
                            code: if passed { None } else { Some("SVC-4003") },
                            message: &format!("预处理结束：passed={passed}，产物差异 {diffs} 项",),
                            data_json: Some(&counts.to_string()),
                            ts: &now,
                        },
                    )?;
                    jobs::set_progress(c, &job_for_task, 1.0, None, None)?;
                    jobs::set_status(
                        c,
                        &job_for_task,
                        if passed { "succeeded" } else { "failed" },
                        if passed { None } else { Some("SVC-4003") },
                        &now,
                    )?;
                    let _ = code;
                    Ok(())
                });
            }
            Err(err) => {
                record_failure(
                    &db,
                    &job_for_task,
                    &err.code,
                    &format!("预处理失败：{}", err.message),
                );
            }
        }
    });

    Ok(job)
}

#[tauri::command]
pub fn preprocess_manifest(
    state: State<'_, AppPaths>,
    project_id: String,
) -> AppResult<Option<Value>> {
    let root = project_root(&state, &project_id)?;
    let path = root.join("reports").join("preprocess_manifest.json");
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path)?;
    let value = serde_json::from_slice(&bytes).map_err(|e| {
        Box::new(AppError::new(
            "SVC-4003",
            "预处理 manifest 无法解析",
            e.to_string(),
        ))
    })?;
    Ok(Some(value))
}

#[tauri::command]
pub async fn config_assert(state: State<'_, AppPaths>, project_id: String) -> AppResult<Value> {
    let root = project_root(&state, &project_id)?;
    let config = root.join("configs").join("config.json");
    let diffusion = root.join("configs").join("diffusion.yaml");
    if !config.is_file() || !diffusion.is_file() {
        return Err(Box::new(AppError::new(
            "SVC-4001",
            "配置还没生成",
            "先跑一次预处理，或从模板导入 config.json / diffusion.yaml",
        )));
    }
    let dataset = root.join("dataset").join("44k");
    let (value, _code) = run_cli(&[
        "config",
        "assert",
        "--config",
        &config.to_string_lossy(),
        "--diffusion",
        &diffusion.to_string_lossy(),
        "--dataset",
        &dataset.to_string_lossy(),
    ])
    .await?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_wav(path: &std::path::Path, seconds: f64) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let sr: u32 = 44_100;
        let frames = (sr as f64 * seconds) as usize;
        let samples: Vec<i16> = (0..frames).map(|i| ((i % 200) as i16) * 10).collect();
        let data_len = (samples.len() * 2) as u32;
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
        bytes.extend_from_slice(b"WAVEfmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&sr.to_le_bytes());
        bytes.extend_from_slice(&(sr * 2).to_le_bytes());
        bytes.extend_from_slice(&2u16.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_len.to_le_bytes());
        for s in &samples {
            bytes.extend_from_slice(&s.to_le_bytes());
        }
        std::fs::write(path, bytes).unwrap();
    }

    #[tokio::test]
    async fn config_assert_blocks_duration_longer_than_shortest_clip() {
        let worker = crate::core::runtime::resolve_worker_dir();
        if !worker.join("svc_bridge").is_dir() {
            eprintln!("skip: worker 源码不在预期位置");
            return;
        }
        let base = std::env::temp_dir().join(format!("svccfg-{}", uuid::Uuid::now_v7().simple()));
        let root = base.join("project");
        std::fs::create_dir_all(root.join("configs")).unwrap();
        write_wav(&root.join("dataset/44k/spk/a.wav"), 1.0);

        let config = serde_json::json!({
            "train": {"batch_size": 2, "epochs": 10, "learning_rate": 0.0001,
                      "keep_ckpts": 3, "all_in_mem": false, "fp16_run": true},
            "model": {"vocoder_name": "nsf-hifigan", "ssl_dim": 768, "speech_encoder": "vec768l12"},
            "data": {"sampling_rate": 44100},
            "spk": {"spk": 0}
        });
        std::fs::write(
            root.join("configs/config.json"),
            serde_json::to_vec(&config).unwrap(),
        )
        .unwrap();
        // duration=3s > 最短切片 1s → 必须被 SVC-4002 拦住
        std::fs::write(
            root.join("configs/diffusion.yaml"),
            "data:\n  duration: 3\n",
        )
        .unwrap();

        let (value, _code) = run_cli(&[
            "config",
            "assert",
            "--config",
            &root.join("configs/config.json").to_string_lossy(),
            "--diffusion",
            &root.join("configs/diffusion.yaml").to_string_lossy(),
            "--dataset",
            &root.join("dataset/44k").to_string_lossy(),
        ])
        .await
        .expect("config assert 必须返回结构化结果");

        assert_eq!(value["passed"], serde_json::json!(false));
        let blocking = value["blocking"].as_array().unwrap();
        assert!(blocking
            .iter()
            .any(|b| b["code"] == serde_json::json!("SVC-4002")));
        let _ = std::fs::remove_dir_all(base);
    }

    #[test]
    fn maps_preprocess_stages_into_disjoint_progress_ranges() {
        assert_eq!(stage_ratio("resample", 0, 100), Some(0.0));
        assert_eq!(stage_ratio("resample", 100, 100), Some(0.10));
        assert_eq!(stage_ratio("flist_config", 1, 1), Some(0.15));
        assert_eq!(stage_ratio("hubert_f0", 0, 489), Some(0.15));
        assert_eq!(stage_ratio("hubert_f0", 489, 489), Some(0.98));

        let halfway = stage_ratio("hubert_f0", 245, 489).expect("进度应可折算");
        assert!(halfway > 0.5 && halfway < 0.6, "halfway={halfway}");

        // 空目录、或者上游多报了几个产物，都不能越过 100%
        assert_eq!(stage_ratio("hubert_f0", 0, 0), Some(0.15));
        assert_eq!(stage_ratio("hubert_f0", 999, 100), Some(0.98));
        assert_eq!(stage_ratio("unknown-stage", 1, 2), None);
    }

    #[test]
    fn product_ratio_climbs_from_resample_to_hubert_features() {
        // 还没产出任何东西
        assert_eq!(product_ratio(0, 0, 100), 0.0);
        // resample 进行到一半：44k 下出现 50/100 个 wav
        let resampling = product_ratio(50, 0, 100);
        assert!(resampling > 0.0 && resampling <= 0.10, "{resampling}");
        // 特征开始出现：489 个切片做出 122 个
        let features = product_ratio(489, 122, 489);
        assert!(features > 0.30 && features < 0.40, "{features}");
        // 全部做完也不越过 100%，最后 1.0 由任务完成时写入
        assert_eq!(product_ratio(489, 489, 489), 0.98);
    }

    #[test]
    fn counts_products_recursively_by_suffix() {
        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("spk").join("sub");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(temp.path().join("a.wav"), b"x").unwrap();
        std::fs::write(nested.join("b.wav"), b"x").unwrap();
        std::fs::write(nested.join("b.wav.f0.npy"), b"x").unwrap();

        assert_eq!(count_wavs(temp.path()), 2);
        assert_eq!(count_with_suffix(temp.path(), ".f0.npy"), 1);
        assert_eq!(count_wavs(&temp.path().join("missing")), 0);
    }
}

/// 把预处理每一步折算成整条链路上的进度区间。
///
/// resample 和 flist_config 都很快，hubert_f0 才是大头（489 个切片约 6 分钟），
/// 所以前三步只占前 15%，给 hubert_f0 留 15%–98%；最后 1.0 在任务完成时写入。
fn stage_ratio(stage: &str, step: u64, total: u64) -> Option<f64> {
    let (start, end) = match stage {
        "resample" => (0.0_f64, 0.10_f64),
        "flist_config" => (0.10, 0.15),
        "hubert_f0" => (0.15, 0.98),
        _ => return None,
    };
    let fraction = if total == 0 {
        0.0
    } else {
        (step.min(total) as f64 / total as f64).clamp(0.0, 1.0)
    };
    Some((start + (end - start) * fraction).clamp(0.0, 0.98))
}

/// 旧运行时的兜底进度：不依赖 worker 的事件，直接盯产物数量。
struct ProductWatcher {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl ProductWatcher {
    fn stop(&self) {
        self.stop
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 统计目录下指定后缀的文件数（递归）。
fn count_with_suffix(root: &std::path::Path, suffix: &str) -> u64 {
    let mut total = 0_u64;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let matches = path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(suffix));
            if matches {
                total += 1;
            }
        }
    }
    total
}

fn count_wavs(root: &std::path::Path) -> u64 {
    count_with_suffix(root, ".wav")
}

/// 产物数量 → 整条链路的进度：还没出特征说明在 resample，出了特征就是在跑 hubert_f0。
fn product_ratio(wavs: u64, feats: u64, raw_total: u64) -> f64 {
    let ratio = if feats > 0 {
        0.15 + 0.83 * (feats as f64 / wavs.max(1) as f64).min(1.0)
    } else if wavs > 0 {
        0.10 * (wavs as f64 / raw_total.max(1) as f64).min(1.0)
    } else {
        0.0
    };
    ratio.clamp(0.0, 0.98)
}

/// 每 2 秒按产物数量写一次进度：resample 阶段看 44k 下的 wav 增长，
/// hubert_f0 阶段看 `.f0.npy` 增长。旧运行时也能看到连续进度。
fn spawn_product_watcher(
    root: std::path::PathBuf,
    db: std::sync::Arc<crate::infra::db::Db>,
    job: String,
) -> ProductWatcher {
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = stop.clone();
    tauri::async_runtime::spawn(async move {
        let dataset = root.join("dataset").join("44k");
        let raw_total = count_wavs(&root.join("dataset_raw")).max(1);
        loop {
            if flag.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            let wavs = count_wavs(&dataset);
            let feats = count_with_suffix(&dataset, ".f0.npy");
            let ratio = product_ratio(wavs, feats, raw_total);
            let _ = db.with(|c| {
                jobs::set_progress(c, &job, ratio, Some(feats as i64), Some(wavs as i64))
            });
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
    });
    ProductWatcher { stop }
}

/// 最近一次 QC 结论：None 表示从未跑过。
fn dataset_qc_verdict_inner(state: &AppPaths, dataset_id: &str) -> AppResult<Option<(bool, i64)>> {
    state.db.with(|c| {
        let row = c
            .query_row(
                "SELECT passed, blocking_count FROM qc_reports WHERE dataset_id = ?1 ORDER BY generated_at DESC LIMIT 1",
                [dataset_id],
                |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, i64>(1)?)),
            )
            .optional()?;
        Ok(row)
    })
}

/// UI 用：读取最新数据集的 QC 结论。
#[tauri::command]
pub fn dataset_qc_verdict(state: State<'_, AppPaths>, project_id: String) -> AppResult<Value> {
    let dataset_id = latest_dataset(&state, &project_id)?;
    let verdict = dataset_qc_verdict_inner(&state, &dataset_id)?;
    Ok(match verdict {
        None => serde_json::json!({ "exists": false, "passed": false, "blocking": 0 }),
        Some((passed, blocking)) => {
            serde_json::json!({ "exists": true, "passed": passed, "blocking": blocking })
        }
    })
}
