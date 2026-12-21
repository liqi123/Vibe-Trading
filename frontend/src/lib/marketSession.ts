const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** A 股盘中时段（北京时间）：集合竞价 09:15-11:30 / 午盘 13:00-15:00。 */
const SESSIONS: ReadonlyArray<readonly [number, number]> = [
  [9 * 60 + 15, 11 * 60 + 30],
  [13 * 60, 15 * 60],
];

const SESSION_STARTS = [9 * 60 + 15, 13 * 60];

function beijingWallMs(now: Date): number {
  return now.getTime() + BEIJING_OFFSET_MS;
}

/** 当前是否处于 A 股盘中（按北京时间，仅按工作日判断；节假日由后端 is_live 兜底）。 */
export function isMarketLive(now = new Date()): boolean {
  const bj = new Date(beijingWallMs(now));
  const weekday = bj.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes();
  return SESSIONS.some(([lo, hi]) => minutes >= lo && minutes < hi);
}

/** 距离下一个交易时段开始的毫秒数（严格晚于当前时刻），用于非盘中暂停轮询后的唤醒。 */
export function msUntilNextMarketOpen(now = new Date()): number {
  const nowWall = beijingWallMs(now);
  const bj = new Date(nowWall);
  const todayStart = Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate());
  for (let dayOffset = 0; dayOffset <= 8; dayOffset++) {
    const dayStart = todayStart + dayOffset * DAY_MS;
    const weekday = new Date(dayStart).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const start of SESSION_STARTS) {
      const candidate = dayStart + start * 60 * 1000;
      if (candidate > nowWall) return candidate - nowWall;
    }
  }
  return 60 * 60 * 1000;
}
