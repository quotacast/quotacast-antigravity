// % hạn mức 5 giờ: chuẩn hóa 4 loại token và hồi quy trọng số không âm (nonNegativeFit).
// Chỉ làm việc với con số. Phương pháp: docs/phuong-phap.md.
import { priceOf } from './pricing.ts';
import type { Usage } from './types.ts';

/** Số khoảng sạch tối thiểu cho chế độ ước lượng thô. */
export const MIN_ROUGH = 5;
/** Số khoảng sạch tối thiểu để học riêng trọng số cho 4 loại token. */
export const MIN_WEIGHTS = 30;
const BASE_MODEL = 'claude-sonnet-5-5';

/** Token của 4 loại, đã quy về cùng "cỡ" mô hình (theo giá đầu vào so với Sonnet 5.5). */
export interface Mix { read: number; write: number; input: number; output: number }
export const KINDS = ['read', 'write', 'input', 'output'] as const;

export const emptyMix = (): Mix => ({ read: 0, write: 0, input: 0, output: 0 });

export function mixOf(model: string, u: Usage): Mix {
  const scale = (priceOf(model)?.input ?? priceOf(BASE_MODEL)!.input) / priceOf(BASE_MODEL)!.input;
  return { read: u.read * scale, write: (u.write5m + u.write1h) * scale, input: u.input * scale, output: u.output * scale };
}

export const tokensOf = (u: Usage) => u.input + u.output + u.read + u.write5m + u.write1h;

/** Hồi quy bình phương tối thiểu với trọng số không âm (hạ tọa độ). */
export function nonNegativeFit(x: number[][], y: number[]): number[] {
  const k = x[0]?.length ?? 0;
  const w = new Array<number>(k).fill(0);
  const left = [...y];
  for (let pass = 0; pass < 2000; pass++) {
    for (let j = 0; j < k; j++) {
      let top = 0, bottom = 0;
      for (let i = 0; i < x.length; i++) { top += x[i]![j]! * left[i]!; bottom += x[i]![j]! ** 2; }
      if (!bottom) continue;
      const next = Math.max(0, w[j]! + top / bottom);
      for (let i = 0; i < x.length; i++) left[i]! -= (next - w[j]!) * x[i]![j]!;
      w[j] = next;
    }
  }
  return w;
}

export type Conversion =
  | { method: 'weights'; points: number; weights: Mix }
  | { method: 'rough'; points: number; perUSD: number }
  | { method: 'none'; points: number };

/** % hạn mức của một khối lượng công việc, hoặc null nếu chưa đủ dữ liệu quy đổi. */
export function toPercent(c: Conversion, usd: number, mix: Mix): number | null {
  if (c.method === 'weights') return KINDS.reduce((a, k) => a + (c.weights[k] * mix[k]) / 1e6, 0);
  return c.method === 'rough' ? c.perUSD * usd : null;
}
