import { z } from 'zod';
import { getBoardSpec } from './boards.js';

export const SFNT_TOTAL_BYTES = 5740;
export const SGPK_BODY_MAX_BYTES = 98048;
export const SGPK_MAX_SLOTS = 32;
export const SGPK_MAX_SLOT_FRAMES = 64;
export const SGPK_MAX_TOTAL_FRAMES = 255;
export const MAX_THEME_JSON_BYTES = 128 * 1024;
export const MAX_PACK_JSON_BYTES = 512 * 1024;

export type CommunityItemType = 'theme' | 'font' | 'gif' | 'pack';
export type BoardScope = 'bar-279' | 'mini-169' | 'both';

const FORBIDDEN_FLASH_KEYS = new Set([
  'rawTheme256',
  'rawExt256',
  'themeSettingsBytes',
  'extSettingsBytes',
  'flashDump',
  'raw0x3F',
  'raw0x5B',
  '0x3F',
  '0x5B',
]);

const PbThemeHeaderSchema = z.object({
  schemaVersion: z.literal(1),
  targetBoards: z.array(z.string().min(1)).min(1),
  title: z.string().trim().min(1).max(80),
  clock: z.record(z.unknown()),
  tags: z.record(z.unknown()),
  faceAppearance: z.record(z.unknown()),
  statusStyle: z.record(z.unknown()),
});

function assertNoForbiddenKeys(node: unknown, depth = 0): void {
  if (depth > 12 || node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      assertNoForbiddenKeys(item, depth + 1);
    }
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (FORBIDDEN_FLASH_KEYS.has(k)) {
      throw new Error(`禁止包含裸 Flash 镜像或非法字段 "${k}"`);
    }
    if (k === 'previewPng' || k === 'preview_png') {
      throw new Error('后端不存储冗余预览图，请移除 previewPng 字段（由前端参数化绘制）');
    }
    assertNoForbiddenKeys(v, depth + 1);
  }
}

function assertNotUfs2(bytes: Uint8Array): void {
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x55 &&
    bytes[1] === 0x46 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x32
  ) {
    throw new Error('社区禁止上传 .ufs2 固件包');
  }
}

function decodeBase64(b64: string, label: string): Uint8Array {
  const clean = b64.trim();
  if (!clean) {
    throw new Error(`${label} 不能为空`);
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.byteLength === 0) {
    throw new Error(`${label} Base64 解码失败`);
  }
  return new Uint8Array(buf);
}

/**
 * 校验 SFNT v2（固定 5,740 B 1bpp 点阵字库）。
 */
export function validateSfntV2Bytes(bytes: Uint8Array): void {
  assertNotUfs2(bytes);
  if (bytes.byteLength !== SFNT_TOTAL_BYTES) {
    throw new Error(
      `SFNT v2 字库体积必须为 ${SFNT_TOTAL_BYTES} B，当前为 ${bytes.byteLength} B`,
    );
  }
}

/**
 * 校验 SGPK v3 正文二进制目录与偏移边界（对齐 packages/peekbit-protocol/src/sgpk.ts）。
 */
export function validateSgpkV3Bytes(bytes: Uint8Array): {
  slotCount: number;
  totalFrames: number;
  slotIndices: number[];
} {
  assertNotUfs2(bytes);
  if (bytes.byteLength < 16 || bytes.byteLength > SGPK_BODY_MAX_BYTES) {
    throw new Error(
      `SGPK v3 正文体积必须在 16..${SGPK_BODY_MAX_BYTES} B 之间，当前为 ${bytes.byteLength} B`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const slotCount = view.getUint8(0);
  if (slotCount < 1 || slotCount > SGPK_MAX_SLOTS) {
    throw new Error(`SGPK v3 槽位数必须在 1..${SGPK_MAX_SLOTS} 之间，当前为 ${slotCount}`);
  }

  const dirEnd = 4 + slotCount * 12;
  if (bytes.byteLength < dirEnd) {
    throw new Error('SGPK v3 目录头长度不足');
  }

  let totalFrames = 0;
  let prevSlot = -1;
  const slotIndices: number[] = [];

  for (let i = 0; i < slotCount; i++) {
    const descBase = 4 + i * 12;
    const slotIndex = view.getUint8(descBase + 0);
    const frameCount = view.getUint8(descBase + 1);
    const fps = view.getUint8(descBase + 2);
    const palOff = view.getUint32(descBase + 4, true);
    const ftOff = view.getUint32(descBase + 8, true);

    if (slotIndex >= SGPK_MAX_SLOTS || slotIndex <= prevSlot) {
      throw new Error(`SGPK v3 槽位索引顺序或范围非法: ${slotIndex}`);
    }
    prevSlot = slotIndex;
    slotIndices.push(slotIndex);

    if (frameCount < 1 || frameCount > SGPK_MAX_SLOT_FRAMES) {
      throw new Error(`SGPK v3 槽位 ${slotIndex} 帧数非法: ${frameCount}`);
    }
    if (fps > 20) {
      throw new Error(`SGPK v3 槽位 ${slotIndex} fps 越界: ${fps}`);
    }
    if (palOff + 32 > bytes.byteLength) {
      throw new Error(`SGPK v3 槽位 ${slotIndex} 调色板偏移越界`);
    }
    if (ftOff + frameCount * 8 > bytes.byteLength) {
      throw new Error(`SGPK v3 槽位 ${slotIndex} 帧描述符表越界`);
    }

    totalFrames += frameCount;
    if (totalFrames > SGPK_MAX_TOTAL_FRAMES) {
      throw new Error(`SGPK v3 总帧数超出上限 ${SGPK_MAX_TOTAL_FRAMES}`);
    }

    for (let f = 0; f < frameCount; f++) {
      const fdBase = ftOff + f * 8;
      const dataOff = view.getUint32(fdBase + 0, true);
      const dataLen = view.getUint16(fdBase + 4, true);
      const enc = view.getUint8(fdBase + 6);
      if (enc !== 0 && enc !== 1) {
        throw new Error(`SGPK v3 不支持的帧编码方式: ${enc}`);
      }
      if (enc === 0 && dataLen !== 5733) {
        throw new Error(`SGPK v3 RAW 帧长度必须为 5733 B，实际 ${dataLen} B`);
      }
      if (enc === 1 && dataLen < 182) {
        throw new Error(`SGPK v3 ROW_RLE 帧长度不足: ${dataLen} B`);
      }
      if (dataOff + dataLen > bytes.byteLength) {
        throw new Error(`SGPK v3 帧载荷越界 (slot=${slotIndex}, frame=${f})`);
      }
    }
  }

  return { slotCount, totalFrames, slotIndices };
}

export function normalizeAppScope(appScope: string): string {
  const trimmed = appScope.trim();
  if (!trimmed || trimmed === 'all') return 'all';
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'all';
  const valid = new Set(['clock-agent-frames', 'clock-agent-proc', 'hw-monitor']);
  for (const p of parts) {
    if (!valid.has(p)) {
      throw new Error(`不支持的固件形态标识: ${p}`);
    }
  }
  return Array.from(new Set(parts)).join(',');
}

export interface ValidatedCommunityPayload {
  payloadBytes: Uint8Array;
  metaJson: string;
  boardScope: BoardScope;
  appScope: string;
}

export function validateCommunityPayload(input: {
  type: CommunityItemType;
  boardScope: BoardScope;
  appScope: string;
  rawBytes: Uint8Array;
  meta?: Record<string, unknown>;
}): ValidatedCommunityPayload {
  if (input.boardScope !== 'both' && !getBoardSpec(input.boardScope)) {
    throw new Error(`未知硬件范围: ${input.boardScope}`);
  }
  const appScope = normalizeAppScope(input.appScope);
  assertNotUfs2(input.rawBytes);

  if (input.type === 'font') {
    validateSfntV2Bytes(input.rawBytes);
    const metaObj = {
      ...(input.meta ?? {}),
      fontBytes: SFNT_TOTAL_BYTES,
    };
    return {
      payloadBytes: input.rawBytes,
      metaJson: JSON.stringify(metaObj),
      boardScope: input.boardScope,
      appScope,
    };
  }

  if (input.type === 'gif') {
    const sgpkInfo = validateSgpkV3Bytes(input.rawBytes);
    const metaObj = {
      ...(input.meta ?? {}),
      slotCount: sgpkInfo.slotCount,
      totalFrames: sgpkInfo.totalFrames,
    };
    return {
      payloadBytes: input.rawBytes,
      metaJson: JSON.stringify(metaObj),
      boardScope: input.boardScope,
      appScope,
    };
  }

  // theme / pack 均为纯语义 .pbtheme v1 JSON
  const limit =
    input.type === 'theme' ? MAX_THEME_JSON_BYTES : MAX_PACK_JSON_BYTES;
  if (input.rawBytes.byteLength === 0 || input.rawBytes.byteLength > limit) {
    throw new Error(
      `${input.type} JSON 体积必须在 1..${limit} B 之间，当前为 ${input.rawBytes.byteLength} B`,
    );
  }

  let parsedJson: Record<string, unknown>;
  try {
    parsedJson = JSON.parse(Buffer.from(input.rawBytes).toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    throw new Error('主题配置必须为合法的 JSON 格式');
  }

  assertNoForbiddenKeys(parsedJson);
  const headerResult = PbThemeHeaderSchema.safeParse(parsedJson);
  if (!headerResult.success) {
    throw new Error(
      `非法的 .pbtheme v1 结构: ${headerResult.error.issues[0]?.message ?? '字段缺失'}`,
    );
  }

  if (input.type === 'theme') {
    if (
      parsedJson.fontPack !== undefined ||
      parsedJson.fontPack2 !== undefined ||
      parsedJson.facePack !== undefined
    ) {
      throw new Error(
        '纯主题配置（theme）不可内嵌字库或媒体包，如需打包请使用 pack 类型或分别发布',
      );
    }
  } else {
    // pack：分别验证可能携带的 fontPack / fontPack2 / facePack
    if (typeof parsedJson.fontPack === 'string') {
      validateSfntV2Bytes(decodeBase64(parsedJson.fontPack, 'fontPack'));
    }
    if (typeof parsedJson.fontPack2 === 'string') {
      validateSfntV2Bytes(decodeBase64(parsedJson.fontPack2, 'fontPack2'));
    }
    if (typeof parsedJson.facePack === 'string') {
      validateSgpkV3Bytes(decodeBase64(parsedJson.facePack, 'facePack'));
    }
  }

  const clock = parsedJson.clock as Record<string, unknown>;
  const faceAppearance = parsedJson.faceAppearance as Record<string, unknown>;
  const includes: string[] = ['配置'];
  if (typeof parsedJson.fontPack === 'string') includes.push('字体 A');
  if (typeof parsedJson.fontPack2 === 'string') includes.push('字体 B');
  if (typeof parsedJson.facePack === 'string') {
    const faceInfo = validateSgpkV3Bytes(decodeBase64(parsedJson.facePack, 'facePack'));
    includes.push(`媒体 ×${faceInfo.slotCount}`);
  }

  const metaObj = {
    ...(input.meta ?? {}),
    includes,
    cfg: {
      skin: clock.skin,
      cardEnabled: clock.cardEnabled,
      cardBgHex: clock.cardBgHex,
      defaultColorHex: clock.defaultColorHex,
      faceFgHex: faceAppearance.faceFgHex,
      ...(typeof (input.meta?.cfg) === 'object' && input.meta?.cfg !== null
        ? (input.meta.cfg as Record<string, unknown>)
        : {}),
    },
  };

  const canonicalBytes = new TextEncoder().encode(JSON.stringify(parsedJson));
  return {
    payloadBytes: canonicalBytes,
    metaJson: JSON.stringify(metaObj),
    boardScope: input.boardScope,
    appScope,
  };
}
