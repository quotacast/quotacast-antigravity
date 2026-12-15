import type { ToolUse } from './actions.ts';
import type { Label } from './labels.ts';
import type { Signals } from './signals.ts';

export interface Usage {
  input: number;
  output: number;
  write5m: number;
  write1h: number;
  read: number;
  webSearches: number;
}

/** Tổng số liệu của một nhóm (một lệnh, một dự án, cả máy). Chỉ chứa con số. */
export interface Totals extends Usage {
  turns: number;
  subagentTurns: number;
  toolCalls: number;
  usd: number;
  /** Số lượt không quy đổi được ra USD vì chưa biết giá mô hình. */
  unpricedTurns: number;
}

/** Một lượt mô hình trả lời. Chỉ chứa mã mô hình, mốc giờ và con số. */
export interface Step {
  time: string;
  model: string;
  /** Ngữ cảnh gửi vào: đầu vào + ghi đệm + đọc đệm. */
  context: number;
  output: number;
  /** Bốn loại token giữ riêng (ghi đệm tách thêm 5 phút / 1 giờ). */
  usage: Usage;
  usd: number | null;
  /** Mức suy nghĩ (effort) Claude Code ghi ở lượt này. */
  effort?: string;
  /** Số công cụ gọi cùng lúc ở bước này. */
  calls?: number;
}

/** Công cụ đang cài lúc lệnh chạy. Chỉ con số. */
export interface ToolEnv {
  /** Công cụ có mặt (nạp sẵn + hoãn nạp). */
  tools: number;
  mcpTools: number;
  mcpServers: number;
  /** Ước lượng token của phần mô tả công cụ (3 ký tự = 1 token). */
  toolTokens: number;
}

/** Một agent con, liên kết với lệnh cha qua lệnh chứa nó. */
export interface Agent {
  id: string;
  agentType: string;
  /** Mô hình agent con thực sự dùng (theo các lượt trong log của nó). */
  models: string[];
  steps: Step[];
  totals: Totals;
  labels: Label[];
}

export interface Command {
  /** Mã lời giao việc (promptId), dùng để khử trùng giữa các phiên. */
  id: string;
  sessionId: string;
  start: string;
  end: string;
  /** Tổng của lệnh = agent chính + các agent con. */
  totals: Totals;
  signals: Signals;
  /** Chỉ các bước của agent chính. */
  steps: Step[];
  agents: Agent[];
  /** Nhãn [tf] của agent chính, theo thứ tự thời gian. Chỉ thêm, không ghi đè. */
  labels: Label[];
  /** Con trỏ từ mọi lần dùng công cụ (kể cả agent con), theo thời gian. */
  tools: ToolUse[];
  /** Người dùng ngắt giữa chừng. */
  interrupted: boolean;
  /** Số ảnh trong ngữ cảnh lúc bắt đầu (kể cả ảnh gửi kèm) và lúc kết thúc. */
  images: number;
  imagesEnd: number;
  /** Thời gian chạy Claude Code tự ghi (0 nếu không có). */
  durationMs: number;
  env?: ToolEnv;
  /** Đánh dấu lệnh thuộc phiên bài test (bench), mặc định không đưa vào lịch sử học dự báo. */
  bench?: boolean;
  /** Lệnh đang chạy dở (chưa có lượt trả lời chốt cuối cùng). */
  active?: boolean;
  /** Chuỗi bước liên tiếp dài nhất cùng gọi một tên công cụ (chỉ số, không lưu đối số). */
  maxToolStreak?: number;
  /** Số thông báo lỗi hệ thống phát sinh trong lệnh (chỉ đếm số). */
  systemErrors?: number;
}

/** Một lần nén ngữ cảnh. */
export interface Compaction {
  sessionId: string;
  time: string;
  postTokens: number;
  preTokens?: number;
  trigger?: string;
}

/** Một lần mất bộ nhớ đệm: ghi đệm tăng vọt, phần đọc đệm hụt hẳn so với ngữ cảnh bước trước. */
export interface CacheMiss {
  sessionId: string;
  time: string;
  /** Khoảng nghỉ từ bước trước, giây. */
  gapSeconds: number;
  modelChanged: boolean;
  written: number;
  expected: number;
}

export interface SessionNotes {
  /** Tên phiên Claude Code tự đặt (bản mới nhất). */
  title?: string;
  /** Dòng recap. */
  recaps: { time: string; text: string }[];
  /** Bản tóm tắt khi compact: chỉ giữ giờ và độ dài làm con trỏ, không chép nội dung. */
  summaries: { time: string; chars: number }[];
}

/** Đối chiếu tổng theo log với tổng chi phí Claude Code tự ghi (dòng cost-state). */
export interface Reconcile {
  sessionId: string;
  logUSD: number;
  claudeUSD: number;
  /** (Claude Code − log) / Claude Code. */
  gap: number;
  /** Lệch quá ngưỡng: số liệu của phiên này bị coi là thiếu. */
  missing: boolean;
}

/** Một lượt bất kỳ (kể cả agent con), dùng để quy đổi sang % hạn mức. */
export interface TimelineTurn {
  time: string;
  usd: number;
  key: string;
  sessionId: string;
  commandId: string;
  model: string;
  usage: Usage;
}

export interface Project {
  key: string;
  name: string;
  sessions: number;
  activeDays: number;
  last: string;
  commands: Command[];
  /** Lượt không gắn được với lệnh nào. Vẫn được cộng vào tổng dự án. */
  outside: Totals;
  totals: Totals;
}

export interface Report {
  projects: Project[];
  models: Map<string, Totals>;
  totals: Totals;
  files: number;
  badLines: number;
  duplicateLines: number;
  compactions: Compaction[];
  cacheMisses: CacheMiss[];
  reconciles: Reconcile[];
  notes: Map<string, SessionNotes>;
  /** Từng lượt (kể cả agent con và lượt ngoài lệnh). */
  timeline: TimelineTurn[];
}
