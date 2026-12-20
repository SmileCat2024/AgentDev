/**
 * 流式片段分段追踪。
 *
 * 上游（尤其按缓冲区批量刷出的中转）常常把一段时间生成的 token 攒成一批再发出：
 * 同一批的片段到达间隔只有几毫秒，批与批之间隔数百毫秒。第一段的 token 在到达
 * 前就已生成完，其生成时刻不可观测；从第二段起，每段送出的 token 对应「上一段
 * 结束 → 本段到达」的间隔。core 的 readRequestTiming 据此丢弃第一段来估算速度。
 *
 * 分段按「相邻有效片段到达间隔 >= STREAM_SEGMENT_GAP_MS」近似切分：只求量级正确，
 * 不追求精确边界。
 */

/** 相邻有效片段到达间隔达到该值（毫秒）视为新的一段 */
export const STREAM_SEGMENT_GAP_MS = 250;

export interface StreamSegmentSummary {
  streamSegments?: number;
  firstSegmentEndAt?: number;
  firstSegmentChars?: number;
  streamChars?: number;
}

export interface StreamSegmentTracker {
  /**
   * 记录一个有效片段到达。
   * @param at 到达时刻（Date.now()）
   * @param chars 该片段送出的生成字符数（正文 + 思考 + 工具参数），可为 0
   */
  add(at: number, chars: number): void;
  /** 写入 LLMRequestTiming 的分段字段；尚无有效片段时返回空对象 */
  summary(): StreamSegmentSummary;
}

export function createStreamSegmentTracker(gapMs: number = STREAM_SEGMENT_GAP_MS): StreamSegmentTracker {
  let segments = 0;
  let lastAt: number | null = null;
  let segmentChars = 0;
  let streamChars = 0;
  let firstSegmentEndAt: number | undefined;
  let firstSegmentChars: number | undefined;

  return {
    add(at, chars) {
      const n = Number.isFinite(chars) && chars > 0 ? chars : 0;
      if (lastAt === null) {
        segments = 1;
        segmentChars = n;
        streamChars = n;
        lastAt = at;
        return;
      }
      if (at - lastAt >= gapMs) {
        if (segments === 1) {
          firstSegmentEndAt = lastAt;
          firstSegmentChars = segmentChars;
        }
        segments += 1;
        segmentChars = n;
      } else {
        segmentChars += n;
      }
      streamChars += n;
      lastAt = at;
    },
    summary() {
      if (segments === 0) return {};
      return {
        streamSegments: segments,
        streamChars,
        ...(firstSegmentEndAt !== undefined
          ? { firstSegmentEndAt, firstSegmentChars: firstSegmentChars ?? 0 }
          : {}),
      };
    },
  };
}
