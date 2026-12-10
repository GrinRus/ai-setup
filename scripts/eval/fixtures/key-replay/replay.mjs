export function directions(events, times) {
  return times.map(time => {
    const last = events.findLast(event => event.at <= time);
    if (!last?.down) return 0;
    return last.key === 'A' || last.key === 'ArrowLeft' ? -1 : 1;
  });
}
