/** A rolling one-second burst counter per directory. Count from the leaf up
 * so that the deepest common ancestor wins. Once hot, its children need no
 * counters. The event journal is independent and still sees every entry. */
const HOT_RATE = 50;
const SECOND = 1000;
const MAX_INTERVAL = 60_000;
type Rate = { start: number; count: number };
export class WatchChurn {
  private rates = new Map<string, Rate>();
  private hot = new Map<string, number>();
  private pressure = false;
  interval: number;

  constructor(private base: number, private capacity: number) {
    this.interval = base;
  }

  observe(path: string, now: number): string | undefined {
    if (!this.base) return;
    for (let p = path; p; p = p.slice(0, p.lastIndexOf("/"))) {
      const last = this.hot.get(p);
      if (last === undefined) continue;
      if (now >= last && now - last < this.interval) {
        this.hot.set(p, now);
        this.pressure = true;
        return p;
      }
      this.hot.delete(p);
    }
    for (let p = path; p; p = p.slice(0, p.lastIndexOf("/"))) {
      const r = this.rates.get(p);
      if (!r || now < r.start || now - r.start >= SECOND) {
        if (this.rates.size >= this.capacity) this.rates.delete(this.rates.keys().next().value!);
        this.rates.set(p, { start: now, count: 1 });
      } else if (++r.count > HOT_RATE) {
        if (this.hot.size >= this.capacity) this.hot.delete(this.hot.keys().next().value!);
        this.hot.set(p, now);
        this.pressure = true;
        // This burst is accounted for. Do not immediately promote a common
        // ancestor just because the next event was in a quiet sibling.
        for (let a = p; a; a = a.slice(0, a.lastIndexOf("/"))) this.rates.delete(a);
        return p;
      }
    }
  }

  get count() { return this.hot.size; }

  advance(now: number) {
    for (const [p, last] of this.hot) if (now < last || now - last >= this.interval) this.hot.delete(p);
    this.rates.clear();
    this.interval = this.pressure
      ? Math.min(Math.max(this.base, MAX_INTERVAL), this.interval * 2)
      : Math.max(this.base, this.interval / 2);
    this.pressure = false;
  }
}
