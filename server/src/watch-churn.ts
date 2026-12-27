/** The deadline runs from the first change, so a continuous stream cannot
 * postpone a checkpoint indefinitely. Never apply global pressure to a cold
 * path. Count leaves before their ancestors to isolate hot siblings. */
const WINDOWS = [150, 1000, 5000, 15000, 30000];
const SECOND = 1000;
const HOT = 50;
type Rate = { start: number; events: number; last: number; level: number };
type Entry = { first: number; due: number; tree: boolean; members?: Set<string> };
const parent = (p: string) => p.slice(0, p.lastIndexOf("/"));
const within = (p: string, root: string) => root === "/" || p === root || p.startsWith(root + "/");

export class WatchChurn {
  private rates = new Map<string, Rate>();
  private hot = new Map<string, Rate>();
  readonly queue = new Map<string, Entry>();
  private slowUntil = 0;
  // Keep the exact union while it fits, including deletions. Only an oversized
  // subtree needs a durable invalidation and a walk on its next read.
  private members = 0;
  collapsed = 0;

  constructor(private cap: number, private capacity: number) {}

  get count() { return this.hot.size; }
  get counters() { return this.rates.size; }
  get interval() {
    let max = 0;
    for (const e of this.queue.values()) max = Math.max(max, e.due - e.first);
    return max;
  }

  clear() {
    this.members = 0;
    this.queue.clear();
    this.hot.clear();
    this.rates.clear();
  }

  feedback(now: number, elapsed: number) {
    if (elapsed > WINDOWS[0]!) this.slowUntil = now + SECOND;
  }

  private sample(p: string, now: number) {
    let rate = this.rates.get(p);
    if (!rate) {
      if (this.rates.size >= this.capacity) this.rates.delete(this.rates.keys().next().value!);
      rate = { start: now, last: now, events: 0, level: 0 };
      this.rates.set(p, rate);
    }
    if (now < rate.start || now - rate.start >= SECOND) {
      // Decay on slow windows too. A trickle of one event every 900 ms
      // must not preserve a storm's 30-second delay forever.
      const quiet = Math.floor(Math.abs(now - rate.last) / SECOND);
      rate.level = Math.max(0, rate.level - Math.max(quiet, Number(rate.events < 4)));
      rate.events = 0;
      rate.start = now;
    }
    rate.last = now;
    const n = ++rate.events;
    const level = n > HOT * 2 ? 4 : n > HOT ? 3 : n >= 16 ? 2 : n >= 4 ? 1 : 0;
    rate.level = Math.max(rate.level, level);
    return rate;
  }

  private include(entry: Entry, path: string) {
    if (!entry.members || entry.members.has(path)) return;
    if (this.members >= this.capacity) {
      this.members -= entry.members.size;
      delete entry.members;
      return;
    }
    entry.members.add(path);
    this.members++;
  }

  private put(p: string, now: number, level: number, tree: boolean, path = p) {
    const pressure = now < this.slowUntil || this.queue.size * 2 >= this.capacity || this.hot.size > 1;
    const window = Math.min(this.cap, WINDOWS[Math.min(WINDOWS.length - 1, level + Number(pressure && level > 0))]!);
    const old = this.queue.get(p);
    if (old && (!tree || old.tree)) {
      old.due = old.first + window;
      if (old.tree) this.include(old, path);
      return;
    }
    const entry: Entry = { first: now, due: now + window, tree };
    if (tree) {
      entry.members = new Set();
      this.include(entry, path);
      for (const [child, e] of this.queue) if (within(child, p)) {
        entry.first = Math.min(entry.first, e.first);
        this.queue.delete(child);
        if (e.members) {
          this.members -= e.members.size;
          for (const member of e.members) this.include(entry, member);
        } else if (e.tree) {
          this.members -= entry.members?.size ?? 0;
          delete entry.members;
        } else this.include(entry, child);
      }
      this.collapsed++;
    }
    entry.due = entry.first + window;
    this.queue.set(p, entry);
  }

  observe(path: string, now: number) {
    const all = this.queue.get("/");
    if (all?.tree && !this.hot.has("/")) return this.include(all, path);
    for (let p = path; p; p = parent(p)) {
      const r = this.hot.get(p);
      if (r && now >= r.last && now - r.last < SECOND) {
        // Measure the hot stream in windows too. A trickle that never
        // quite pauses for a second must still let the folder cool.
        if (now - r.start >= SECOND) {
          if (r.events < 4) {
            this.hot.delete(p);
            this.rates.delete(p);
            const pending = this.queue.get(p);
            if (pending) return this.include(pending, path);
            break;
          }
          r.start = now;
          r.events = 0;
        }
        r.last = now;
        if (++r.events > HOT * 2) r.level = 4;
        this.put(p, now, r.level, true, path);
        return;
      }
      if (r) this.hot.delete(p);
      const queued = this.queue.get(p);
      if (queued?.tree) return this.include(queued, path);
    }
    const leaf = this.sample(path, now);
    // Count each direct change at its parent. Further up, count a branch
    // only when it first becomes active this second. A hundred output files
    // in a single build must not throttle its workspace, while a hundred
    // different build directories need a common checkpoint.
    for (let p = path; p; p = parent(p)) {
      const rate = p === path ? leaf : this.sample(p, now);
      if (rate.events <= HOT) {
        if (p !== path && rate.events > 1) break;
        continue;
      }
      if (this.hot.size >= this.capacity) this.hot.delete(this.hot.keys().next().value!);
      this.hot.set(p, rate);
      // Do not charge the same burst to a quiet sibling's common parent.
      for (let a = parent(p); a; a = parent(a)) this.rates.delete(a);
      this.put(p, now, rate.level, true, path);
      return;
    }
    this.put(path, now, leaf.level, false);
    if (this.queue.size >= this.capacity) {
      // Prefer compacting siblings to invalidating unrelated top-level paths.
      let root = parent(path);
      while (root && ![...this.queue.keys()].some(p => p !== path && within(p, root))) root = parent(root);
      this.put(root || "/", now, 3, true);
    }
  }

  take(now: number, force = false) {
    const trees: string[] = [], paths: string[] = [];
    for (const [p, r] of this.hot) if (now < r.last || now - r.last >= SECOND) this.hot.delete(p);
    for (const [p, e] of this.queue) {
      // After a quiet second the storm has passed. Publish its final state
      // without waiting out the old maximum window.
      if (!force && now >= e.first && now < e.due && (!e.tree || this.hot.has(p))) continue;
      this.queue.delete(p);
      if (e.members) {
        this.members -= e.members.size;
        for (const member of e.members) paths.push(member);
      } else (e.tree ? trees : paths).push(p);
    }
    return { trees, paths };
  }
}
