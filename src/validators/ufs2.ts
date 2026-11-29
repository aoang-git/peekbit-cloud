import { getBoardSpec } from './boards.js';

export const UFS2_MAGIC = 'UFS2';
export const UFS2_MANIFEST_BYTES = 144;
export const UFS2_CIPHER_BLOCK_BYTES = 1024;
export const UFS2_AUTH_TAG_BYTES = 16;
export const UFS2_RECORD_BYTES = UFS2_CIPHER_BLOCK_BYTES + UFS2_AUTH_TAG_BYTES;

export interface ParsedUfs2Manifest {
  magic: string;
  series: number;
  hardware: number;
  layout: number;
  securityVer: number;
  buildVer: number;
  minBootVer: number;
  imageLen: number;
  keyId: number;
  declaredImageLimit: number;
  totalBytes: number;
}

/**
 * 解析并校验官方签名 .ufs2 包头与正文记录边界，同时核对目标板卡的容量上限。
 */
export function parseAndValidateUfs2(
  raw: Uint8Array,
  boardId: string,
): ParsedUfs2Manifest {
  const board = getBoardSpec(boardId);
  if (!board) {
    throw new Error(`未知硬件型号 "${boardId}"`);
  }

  if (raw.byteLength < UFS2_MANIFEST_BYTES) {
    throw new Error(
      `无效的 .ufs2 文件：长度仅 ${raw.byteLength} B，小于清单头 ${UFS2_MANIFEST_BYTES} B`,
    );
  }

  const magic = String.fromCharCode(raw[0]!, raw[1]!, raw[2]!, raw[3]!);
  if (magic !== UFS2_MAGIC) {
    throw new Error(`无效的 .ufs2 文件头魔数 "${magic}"`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const series = view.getUint32(4, true);
  const hardware = view.getUint32(8, true);
  const layout = view.getUint32(12, true);
  const securityVer = view.getUint32(16, true);
  const buildVer = view.getUint32(20, true);
  const minBootVer = view.getUint32(24, true);
  const imageLen = view.getUint32(28, true);
  const keyId = view.getUint32(32, true);
  const declaredImageLimit = view.getUint32(76, true);

  const bodyLen = raw.byteLength - UFS2_MANIFEST_BYTES;
  const fullRecords = Math.floor(imageLen / UFS2_CIPHER_BLOCK_BYTES);
  const tailCipher = imageLen % UFS2_CIPHER_BLOCK_BYTES;
  const expectedBodyLen =
    fullRecords * UFS2_RECORD_BYTES +
    (tailCipher > 0 ? tailCipher + UFS2_AUTH_TAG_BYTES : 0);

  if (imageLen === 0 || bodyLen !== expectedBodyLen) {
    throw new Error(
      `无效的 .ufs2 正文长度：期望 ${expectedBodyLen} B（imageLen=${imageLen}），实际 ${bodyLen} B`,
    );
  }

  if (imageLen > board.maxAppBytes) {
    throw new Error(
      `固件体积 ${imageLen} B 超出 ${board.displayName} 应用区上限 ${board.maxAppBytes} B`,
    );
  }

  const limitOk =
    declaredImageLimit === board.maxAppBytes ||
    (board.declaredImageLimitAllowZero && declaredImageLimit === 0);
  if (!limitOk) {
    throw new Error(
      `固件声明容量上限（${declaredImageLimit} B）与 ${board.displayName}（${board.maxAppBytes} B）不匹配`,
    );
  }

  return {
    magic,
    series,
    hardware,
    layout,
    securityVer,
    buildVer,
    minBootVer,
    imageLen,
    keyId,
    declaredImageLimit,
    totalBytes: raw.byteLength,
  };
}
