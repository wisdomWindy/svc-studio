/** 上游 Losses 数组的分量顺序与显示名。
 *
 * 上游 train.py: `losses = [loss_disc, loss_gen, loss_fm, loss_mel, loss_kl]`。
 * 早期界面直接画 `losses[0]`，即**判别器损失**——GAN 对抗项天然震荡、
 * 不随训练下降，用户看到只会困惑「这算好还是不好」。
 * 真正与音质相关的是 Mel（旋律谱重建）与 KL（后验收敛）。
 *
 * keep: 1=mel, 2=kl, 3=disc, 4=gen —— 与 LOSS_COMPONENTS 的 key 对应。
 */
import type { JobEvent } from "@/types";
import type { LossPoint } from "@/lib/curve";

export interface LossComponent {
  key: string;
  index: number;
  label: string;
  hint: string;
}

export const LOSS_COMPONENTS: [LossComponent, ...LossComponent[]] = [
  { key: "mel", index: 3, label: "Mel 损失", hint: "旋律谱重建误差，最贴近听感，通常缓慢下降" },
  { key: "kl", index: 4, label: "KL 损失", hint: "后验对齐程度，正常会明显下降" },
  { key: "disc", index: 0, label: "判别器损失", hint: "对抗项，围绕稳定值震荡属正常，不看趋势" },
  { key: "gen", index: 1, label: "生成器对抗损失", hint: "对抗项，同样震荡" },
  { key: "fm", index: 2, label: "特征匹配损失", hint: "判别器中间层差异，一般平稳" },
];

export function lossComponent(key: string): LossComponent {
  return LOSS_COMPONENTS.find((c) => c.key === key) ?? LOSS_COMPONENTS[0]!;
}

/** 从 CURVE 事件里按分量取「步数 → 数值」序列。 */
export function parseLossComponent(events: JobEvent[], key: string): LossPoint[] {
  const component = lossComponent(key);
  const points: LossPoint[] = [];
  for (const event of events) {
    if (event.code !== "CURVE" || !event.dataJson) continue;
    try {
      const data = JSON.parse(event.dataJson) as { step?: number; losses?: unknown };
      const losses = Array.isArray(data.losses) ? data.losses : [];
      const value = losses[component.index];
      if (typeof data.step === "number" && typeof value === "number" && Number.isFinite(value)) {
        points.push({ step: data.step, value });
      }
    } catch {
      // 忽略坏样本
    }
  }
  points.sort((a, b) => a.step - b.step);
  return points;
}
