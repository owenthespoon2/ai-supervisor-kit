// JST off-peak: peak = weekdays 10:00-13:00 and 15:00-19:00 JST.
export function jstParts(date) {
  const j = new Date(date.getTime() + 9 * 3600e3);
  return { day: j.getUTCDay(), hour: j.getUTCHours() + j.getUTCMinutes() / 60 };
}
export function isPeak(date = new Date()) {
  const { day, hour } = jstParts(date);
  if (day === 0 || day === 6) return false;
  return (hour >= 10 && hour < 13) || (hour >= 15 && hour < 19);
}
export const isOffPeak = (d) => !isPeak(d);
