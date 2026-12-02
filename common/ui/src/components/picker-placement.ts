export interface PickerPlacement {
  /** 弹层向上展开（触发器下方放不下时）。 */
  dropUp: boolean;
  /** 弹层最大高度：向下时按窗口剩余空间收缩，列表自己滚动，不伸出窗口。 */
  maxHeight: number;
}

/**
 * 运行时 / 模型选择器弹层的摆放。
 *
 * 默认向下。下方不足 260px 且上方更宽敞时向上（「创建智能体」弹窗里的模型选择器就在底部）；
 * 其余情况保持向下，但把高度收到剩余空间以内——否则弹层下缘会挂到窗口外面，最后几项够不着。
 */
export function pickerPlacement(trigger: Element | null): PickerPlacement {
  const rect = trigger?.getBoundingClientRect();
  if (!rect) return { dropUp: false, maxHeight: 400 };
  const below = window.innerHeight - rect.bottom - 16;
  const above = rect.top - 16;
  const dropUp = below < 260 && above > below;
  return { dropUp, maxHeight: Math.min(400, Math.max(160, dropUp ? above : below)) };
}
