const minute = 60_000;
const day = 1440 * minute;

function field(text: string, min: number, max: number) {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match?.[1]) throw new RangeError('Cron 表达式无效');
    const [first, last] = match[1].split('-');
    const start = first === '*' ? min : Number(first);
    const end = first === '*' ? max : last === undefined ? start : Number(last);
    const step = Number(match[2] ?? 1);
    if (start < min || end > max || end < start || step < 1 || step > max - min + 1 || (match[2] && first !== '*' && last === undefined)) {
      throw new RangeError('Cron 表达式无效');
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

export function cron(expr: string, timeZone: string) {
  const parts = expr.trim().split(/\s+/);
  const [min, hour, date, month, week] = parts;
  if (parts.length !== 5 || !min || !hour || !date || !month || !week) throw new RangeError('Cron 表达式需要五段');
  const minutes = [...field(min, 0, 59)].sort((a, b) => a - b);
  const hours = [...field(hour, 0, 23)].sort((a, b) => a - b);
  const dates = field(date, 1, 31);
  const months = field(month, 1, 12);
  const weekdays = new Set([...field(week, 0, 7)].map(value => value % 7));
  const unrestrictedDay = dates.size === 31 || weekdays.size === 7;
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
  function civil(at: number) {
    const parts = new Map(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(Number(parts.get('year')), Number(parts.get('month')) - 1, Number(parts.get('day')), Number(parts.get('hour')), Number(parts.get('minute')));
  }
  return (after: number) => {
    const firstDay = Math.floor(civil(after) / day) * day;
    // 世纪年跳过闰日时，两次 2 月 29 日最多相隔八年。
    for (let localDay = firstDay; localDay <= firstDay + 366 * 8 * day; localDay += day) {
      const calendar = new Date(localDay);
      if (!months.has(calendar.getUTCMonth() + 1)) continue;
      const dom = dates.has(calendar.getUTCDate());
      const dow = weekdays.has(calendar.getUTCDay());
      if (!(unrestrictedDay ? dom && dow : dom || dow)) continue;
      // 取当地日期前后两侧的偏移，逐一回验以区分夏令时缺口和重复时段。
      const offsets = new Set([-36, -24, -12, 0, 12, 24, 36].map(hour => {
        const sample = localDay + hour * 60 * minute;
        return civil(sample) - sample;
      }));
      let next = Infinity;
      for (const hour of hours) for (const min of minutes) {
        const local = localDay + (hour * 60 + min) * minute;
        for (const offset of offsets) {
          const candidate = local - offset;
          if (after < candidate && candidate < next && civil(candidate) === local) next = candidate;
        }
        if (offsets.size === 1 && Number.isFinite(next)) return next;
      }
      if (Number.isFinite(next)) return next;
    }
    throw new RangeError('Cron 表达式没有可运行的日期');
  };
}
