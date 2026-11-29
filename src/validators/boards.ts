export interface BoardSpec {
  boardId: string;
  displayName: string;
  maxAppBytes: number;
  declaredImageLimitAllowZero: boolean;
  supportedApps: readonly string[];
}

/**
 * 与 peekbit-spec/boards/*.json 保持一致的板卡容量与功能白名单。
 */
export const BOARD_SPECS: Record<string, BoardSpec> = {
  'bar-279': {
    boardId: 'bar-279',
    displayName: 'PeekBit Bar (2.79")',
    maxAppBytes: 225280,
    declaredImageLimitAllowZero: true,
    supportedApps: ['clock-agent-frames', 'clock-agent-proc', 'hw-monitor'],
  },
  'mini-169': {
    boardId: 'mini-169',
    displayName: 'PeekBit Mini (1.69")',
    maxAppBytes: 122880,
    declaredImageLimitAllowZero: false,
    supportedApps: ['clock-agent-proc', 'hw-monitor'],
  },
};

export function getBoardSpec(boardId: string): BoardSpec | undefined {
  return BOARD_SPECS[boardId];
}
