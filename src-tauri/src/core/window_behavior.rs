//! 关闭窗口的行为语义。
//!
//! 这里只做「设置值 → 行为 → 动作」的纯映射，不碰任何 Tauri 类型：
//! 装配（托盘、窗口隐藏、原生确认框）留在 `lib.rs`，这样本模块可以脱离
//! WebView/窗口环境做单元测试。

use serde_json::Value;

/// 用户设置「关闭窗口时」的两种行为。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CloseBehavior {
    /// 默认：窗口收进托盘，进程与任务继续。
    #[default]
    Tray,
    /// 直接退出软件（有运行中任务时先确认）。
    Quit,
}

impl CloseBehavior {
    /// 解析设置值。缺省、非法值、类型不符一律回落到默认的托盘行为，
    /// 避免脏数据把「关窗」变成「静默退出」。
    pub fn parse(value: Option<&Value>) -> Self {
        match value.and_then(Value::as_str) {
            Some("quit") => Self::Quit,
            _ => Self::Tray,
        }
    }
}

/// 关闭窗口时要执行的动作。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// 隐藏到托盘，进程继续。
    HideToTray,
    /// 直接退出进程。
    ExitNow,
    /// 先向用户确认，再决定是否退出。
    ConfirmExit,
}

/// 决策：行为 + 运行中任务数 → 动作。
///
/// 只有「直接退出」且确实有任务在跑才需要确认；托盘行为不查任务数。
pub fn decide_close_action(behavior: CloseBehavior, running_jobs: i64) -> CloseAction {
    match behavior {
        CloseBehavior::Tray => CloseAction::HideToTray,
        CloseBehavior::Quit if running_jobs > 0 => CloseAction::ConfirmExit,
        CloseBehavior::Quit => CloseAction::ExitNow,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_tray() {
        assert_eq!(CloseBehavior::parse(None), CloseBehavior::Tray);
        assert_eq!(CloseBehavior::default(), CloseBehavior::Tray);
    }

    #[test]
    fn reads_the_two_known_values() {
        assert_eq!(
            CloseBehavior::parse(Some(&Value::String("tray".into()))),
            CloseBehavior::Tray
        );
        assert_eq!(
            CloseBehavior::parse(Some(&Value::String("quit".into()))),
            CloseBehavior::Quit
        );
    }

    #[test]
    fn garbage_falls_back_to_tray() {
        for value in [
            Value::String("QUIT".into()),
            Value::String("".into()),
            Value::String("exit".into()),
            Value::Bool(true),
            Value::Null,
            serde_json::json!({ "behavior": "quit" }),
        ] {
            assert_eq!(CloseBehavior::parse(Some(&value)), CloseBehavior::Tray);
        }
    }

    #[test]
    fn tray_never_quits_even_with_running_jobs() {
        assert_eq!(
            decide_close_action(CloseBehavior::Tray, 0),
            CloseAction::HideToTray
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Tray, 3),
            CloseAction::HideToTray
        );
    }

    #[test]
    fn quit_exits_immediately_without_running_jobs() {
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, 0),
            CloseAction::ExitNow
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, -1),
            CloseAction::ExitNow
        );
    }

    #[test]
    fn quit_with_running_jobs_asks_first() {
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, 1),
            CloseAction::ConfirmExit
        );
        assert_eq!(
            decide_close_action(CloseBehavior::Quit, 12),
            CloseAction::ConfirmExit
        );
    }
}
