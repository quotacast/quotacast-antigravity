// Khi nào thì lên tiếng. Ngưỡng nằm trong file cấu hình; nhích vài % thì im lặng.
import type { Config } from './config.ts';
import type { Forecast } from './forecast.ts';
import { toPercent, type Conversion, type Mix } from './percent.ts';

export function isBloated(config: Config, conversion: Conversion, f: Forecast | null, spent: { usd: number; mix: Mix }): boolean {
  if (!f?.hi || spent.usd <= f.hi.usd) return false;
  const now = toPercent(conversion, spent.usd, spent.mix), upper = toPercent(conversion, f.hi.usd, f.hi.mix);
  return now !== null && upper !== null ? now - upper >= config.phinh_diem : spent.usd >= f.hi.usd * (1 + config.phinh_ty_le);
}

/** Lệnh lớn: cận trên vượt phần cho phép của hạn mức còn lại, hoặc vượt luôn phần còn lại. */
export function bigCommand(config: Config, upper: number | undefined, used: number | undefined): { left: number; over: boolean } | null {
  if (upper === undefined || used === undefined) return null;
  const left = Math.max(0, 100 - used);
  const over = upper > left;
  return over || upper > config.nguong_lenh_lon * left ? { left, over } : null;
}
