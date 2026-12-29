/** The deadline runs from the first change, so a continuous stream cannot
 * postpone a checkpoint indefinitely. Never apply global pressure to a cold
 * path. Count leaves before their ancestors to isolate hot siblings. */
const WINDOWS = [150, 1000, 5000, 15000, 30000, 60000];
const SECOND = 1000;
const HOT = 50;
const TRICKLE_PROMOTE = 3;
const TREE_MEMBERS = 64;
type Rate = { start: number; events: number; last: number; level: number; streak: number };
type Entry = { first: number; due: number; tree: boolean; members?: Set<string>; collapsed?: boolean };
const parent = (p: string) => p.slice(0, p.lastIndexOf("/"));
const within = (p: string, root: string) => root === "/" || p === root || p.startsWith(root + "/");

export class WatchChurn {
  private rates = new Map<string, Rate>();
  // Once an ancestor is hot, repeated events below it need no walk up
  // the path. Cache only exact routing decisions for this hot set.
  private routes = new Map<string, string>();
  private hot = new Map<string, Rate>();
  readonly queue = new Map<string, Entry>();
  // Lower bound updated in O(1) on insertion, recomputed when a timer fires.
  private nextDue = Infinity;
  private capAt = Infinity;
  private batchAfter = 0;

  // Keep the first quiet edit responsive. During sustained changes, share
  // the next settle interval across paths, without extending any hard cap.
  get nextAt() { return Math.min(this.capAt, Math.max(this.nextDue, this.batchAfter)); }
  private slowUntil = 0;
  // Keep the exact union while it fits, including deletions. Only an oversized
  // subtree needs a durable invalidation and a walk on its next read.
  private members = 0;
  collapsed = 0;

  constructor(private cap: number, private capacity: number, private settleMs = 0) {}

  get count() { return this.hot.size; }
  get counters() { return this.rates.size; }
  get interval() {
    let max = 0;
    for (const e of this.queue.values()) max = Math.max(max, e.due - e.first);
    return max;
  }

  clear() {
    this.nextDue = this.capAt = Infinity;
    this.batchAfter = 0;
    this.members = 0;
    this.queue.clear();
    this.routes.clear();
    this.hot.clear();
    this.rates.clear();
  }

  feedback(now: number, elapsed: number) {
    if (elapsed > WINDOWS[0]!) this.slowUntil = now + SECOND;
  }

  private sample(p: string, now: number, count = 1, promote = true) {
    let rate = this.rates.get(p);
    if (!rate) {
      if (this.rates.size >= this.capacity) this.rates.delete(this.rates.keys().next().value!);
      rate = { start: now, last: now, events: 0, level: 0, streak: 0 };
      this.rates.set(p, rate);
    }
    if (now < rate.start || now - rate.start >= SECOND) {
      if (!promote) {
        const elapsed = Math.max(1, Math.floor(Math.abs(now - rate.start) / SECOND));
        rate.streak = 0;
        rate.level = Math.max(0, rate.level - elapsed);
      } else {
        const quiet = Math.floor(Math.abs(now - rate.last) / SECOND);
        if (quiet >= 2 || now < rate.last) {
          // Decay cleanly once the path has been quiet for at least 2 s.
          rate.streak = 0;
          rate.level = Math.max(0, rate.level - Math.max(quiet, 1));
        } else {
          // Promote repeatedly-active paths across consecutive windows so
          // persistent 1-3 ev/s trickles back off instead of staying at level 0.
          rate.streak++;
          if (rate.streak >= TRICKLE_PROMOTE) {
            rate.level = Math.min(WINDOWS.length - 1, rate.level + 1);
            rate.streak = 0;
          }
        }
      }
      rate.events = 0;
      rate.start = now;
    }
    rate.last = now;
    const n = (rate.events += count);
    const level = n > HOT * 4 ? 5 : n > HOT * 2 ? 4 : n > HOT ? 3 : n >= 16 ? 2 : n >= 4 ? 1 : 0;
    rate.level = Math.max(rate.level, level);
    return rate;
  }

  private include(entry: Entry, path: string) {
    if (!entry.members || entry.members.has(path)) return;
    if (entry.members.size >= TREE_MEMBERS || this.members >= this.capacity) {
      this.members -= entry.members.size;
      delete entry.members;
      return;
    }
    entry.members.add(path);
    this.members++;
  }

  private put(p: string, now: number, level: number, tree: boolean, path?: string, collapsed = false) {
    const pressure = now < this.slowUntil || this.queue.size * 2 >= this.capacity || this.hot.size > 1;
    const window = Math.min(this.cap, WINDOWS[Math.min(WINDOWS.length - 1, level + Number(pressure && level > 0))]!);
    const old = this.queue.get(p);
    if (old && (!tree || old.tree)) {
      old.due = old.first + window;
      this.nextDue = Math.min(this.nextDue, old.due);
      if (collapsed) old.collapsed = true;
      if (old.tree && path !== undefined) this.include(old, path);
      return;
    }
    const entry: Entry = { first: now, due: now + window, tree, ...(collapsed ? { collapsed: true } : {}) };
    if (tree) {
      entry.members = new Set();
      if (path !== undefined) this.include(entry, path);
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
    this.capAt = Math.min(this.capAt, entry.first + this.cap);
    this.nextDue = Math.min(this.nextDue, entry.due, tree && !collapsed ? now + SECOND : Infinity);
  }

  private compact(now: number, exclude: string) {
    const target = Math.floor(this.capacity * 0.85);
    const maxIters = Math.max(1, Math.min(64, this.queue.size - target + 1));
    this.routes.clear();
    const nonExcl = new Map<string, number>();
    const excl = new Map<string, number>();
    for (const p of this.queue.keys()) {
      if (p === exclude) {
        for (let a = p; a && a !== "/"; a = parent(a)) {
          excl.set(a, (excl.get(a) ?? 0) + 1);
        }
        continue;
      }
      for (let a = p; a && a !== "/"; a = parent(a)) {
        const map = within(exclude, a) ? excl : nonExcl;
        map.set(a, (map.get(a) ?? 0) + 1);
      }
    }
    const selected: string[] = [];
    let simSize = this.queue.size;
    const pickFrom = (map: Map<string, number>): [string, number] => {
      let best = "";
      let bestCount = 1;
      for (const [a, count] of map) {
        if (count < 2) continue;
        if (selected.some((r) => within(a, r))) {
          map.delete(a);
          continue;
        }
        if (count > bestCount || (count === bestCount && a.length > best.length)) {
          best = a;
          bestCount = count;
        }
      }
      return [best, bestCount];
    };
    for (let i = 0; i < maxIters && simSize > target; i++) {
      let [root, count] = pickFrom(nonExcl);
      let fromExcl = false;
      if (!root) {
        [root, count] = pickFrom(excl);
        fromExcl = true;
      }
      if (!root) {
        root = "/";
        count = simSize;
      }
      if (simSize <= this.capacity && within(exclude, root)) break;
      selected.push(root);
      if (root === "/") {
        simSize = 1;
        break;
      }
      (fromExcl ? excl : nonExcl).delete(root);
      const delta = count - 1;
      if (delta <= 0) break;
      simSize -= delta;
      for (let a = parent(root); a && a !== "/"; a = parent(a)) {
        const map = within(exclude, a) ? excl : nonExcl;
        const prev = map.get(a);
        if (prev !== undefined) {
          const next = prev - delta;
          if (next < 2) map.delete(a);
          else map.set(a, next);
        }
      }
    }
    if (!selected.length) return;
    for (const root of selected) {
      const rate = this.hot.get(root) ?? this.rates.get(root) ?? { start: now, last: now, events: HOT + 1, level: 3, streak: 0 };
      rate.last = now;
      rate.level = Math.max(rate.level, 3);
      if (!this.hot.has(root) && this.hot.size >= this.capacity) this.hot.delete(this.hot.keys().next().value!);
      this.hot.set(root, rate);
      this.collapsed++;
    }
    const roots = selected.filter((r, idx) => !selected.some((other, j) => j !== idx && within(r, other)));
    const maximal = new Map<string, Entry>();
    const windows = new Map<string, number>();
    const pressure = now < this.slowUntil || this.queue.size * 2 >= this.capacity || this.hot.size > 1;
    for (const root of roots) {
      const rate = this.hot.get(root)!;
      const window = Math.min(this.cap, WINDOWS[Math.min(WINDOWS.length - 1, rate.level + Number(pressure && rate.level > 0))]!);
      windows.set(root, window);
      maximal.set(root, { first: now, due: now + window, tree: true, collapsed: true, members: new Set() });
    }
    const hasRoot = maximal.has("/");
    for (const [child, e] of this.queue) {
      let owner: Entry | undefined;
      if (hasRoot) {
        owner = maximal.get("/");
      } else {
        for (let a = child; a && a !== "/"; a = parent(a)) {
          const candidate = maximal.get(a);
          if (candidate) { owner = candidate; break; }
        }
      }
      if (!owner) continue;
      owner.first = Math.min(owner.first, e.first);
      this.queue.delete(child);
      if (e.members) {
        this.members -= e.members.size;
        for (const member of e.members) this.include(owner, member);
      } else if (e.tree) {
        this.members -= owner.members?.size ?? 0;
        delete owner.members;
      } else this.include(owner, child);
    }
    for (const [root, entry] of maximal) {
      entry.due = entry.first + windows.get(root)!;
      this.queue.set(root, entry);
      this.capAt = Math.min(this.capAt, entry.first + this.cap);
      this.nextDue = Math.min(this.nextDue, entry.due);
    }
  }

  observe(path: string, now: number, count = 1) {
    if (this.hot.size || this.queue.size) {
      let cooled = false;
      const cached = this.routes.get(path);
      if (cached !== undefined) {
        const r = this.hot.get(cached);
        if (r && now >= r.last && now - r.last < SECOND) {
          if (now - r.start >= SECOND) {
            if (r.events < 4) {
              this.hot.delete(cached);
              this.rates.delete(cached);
              const pending = this.queue.get(cached);
              if (pending) return this.include(pending, path);
              cooled = true;
            } else {
              r.start = now;
              r.events = count;
              r.last = now;
              if (++r.streak >= TRICKLE_PROMOTE) {
                r.level = Math.min(WINDOWS.length - 1, r.level + 1);
                r.streak = 0;
              }
              if (r.events > HOT * 4) r.level = Math.max(r.level, 5);
              else if (r.events > HOT * 2) r.level = Math.max(r.level, 4);
              this.put(cached, now, r.level, true, path);
              return;
            }
          } else {
            r.last = now;
            if ((r.events += count) > HOT * 4) r.level = Math.max(r.level, 5);
            else if (r.events > HOT * 2) r.level = Math.max(r.level, 4);
            const old = this.queue.get(cached);
            if (old && old.tree) {
              const pressure = now < this.slowUntil || this.queue.size * 2 >= this.capacity || this.hot.size > 1;
              const window = Math.min(this.cap, WINDOWS[Math.min(WINDOWS.length - 1, r.level + Number(pressure && r.level > 0))]!);
              const due = old.first + window;
              if (due !== old.due) {
                old.due = due;
                if (due < this.nextDue) this.nextDue = due;
              }
              if (old.members && !old.members.has(path)) this.include(old, path);
              return;
            }
            this.put(cached, now, r.level, true, path);
            return;
          }
        }
      }
      if (!cooled) {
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
              if (++r.streak >= TRICKLE_PROMOTE) {
                r.level = Math.min(WINDOWS.length - 1, r.level + 1);
                r.streak = 0;
              }
            }
            if (this.routes.size < this.capacity) this.routes.set(path, p);
            r.last = now;
            if ((r.events += count) > HOT * 4) r.level = Math.max(r.level, 5);
            else if (r.events > HOT * 2) r.level = Math.max(r.level, 4);
            this.put(p, now, r.level, true, path);
            return;
          }
          if (r) this.hot.delete(p);
          const queued = this.queue.get(p);
          if (queued?.tree) return this.include(queued, path);
        }
      }
      if (path !== "/") {
        const rootHot = this.hot.get("/");
        if (rootHot && now >= rootHot.last && now - rootHot.last < SECOND) {
          if (now - rootHot.start >= SECOND) {
            if (rootHot.events < 4) {
              this.hot.delete("/");
              this.rates.delete("/");
              const pending = this.queue.get("/");
              if (pending) return this.include(pending, path);
            } else {
              rootHot.start = now;
              rootHot.events = 0;
              rootHot.last = now;
              if (++rootHot.streak >= TRICKLE_PROMOTE) {
                rootHot.level = Math.min(WINDOWS.length - 1, rootHot.level + 1);
                rootHot.streak = 0;
              }
              if ((rootHot.events += count) > HOT * 4) rootHot.level = Math.max(rootHot.level, 5);
              else if (rootHot.events > HOT * 2) rootHot.level = Math.max(rootHot.level, 4);
              this.put("/", now, rootHot.level, true, path, true);
              return;
            }
          } else {
            rootHot.last = now;
            if ((rootHot.events += count) > HOT * 4) rootHot.level = Math.max(rootHot.level, 5);
            else if (rootHot.events > HOT * 2) rootHot.level = Math.max(rootHot.level, 4);
            this.put("/", now, rootHot.level, true, path, true);
            return;
          }
        } else if (rootHot) this.hot.delete("/");
        const all = this.queue.get("/");
        if (all?.tree) return this.include(all, path);
      }
    }
    const leaf = this.sample(path, now, count);
    // Count each direct change at its parent. Further up, count a branch
    // only when it first becomes active this second. A hundred output files
    // in a single build must not throttle its workspace, while a hundred
    // different build directories need a common checkpoint.
    let firstAnc = true;
    for (let p = path; p; p = parent(p)) {
      const inc = p === path || firstAnc ? count : 1;
      const rate = p === path ? leaf : this.sample(p, now, inc, false);
      if (rate.events <= HOT) {
        if (p !== path) {
          if (firstAnc) {
            firstAnc = false;
            if (rate.events > count) break;
          } else if (rate.events > 1) {
            break;
          }
        }
        continue;
      }
      if (this.hot.size >= this.capacity) this.hot.delete(this.hot.keys().next().value!);
      this.routes.clear();
      this.hot.set(p, rate);
      // Do not charge the same burst to a quiet sibling's common parent.
      for (let a = parent(p); a; a = parent(a)) this.rates.delete(a);
      this.put(p, now, rate.level, true, path);
      return;
    }
    this.put(path, now, leaf.level, false);
    if (this.queue.size > this.capacity) {
      // Compact the heaviest existing subtree rather than climbing from a quiet path.
      this.compact(now, path);
    }
  }

  take(now: number, force = false, batchCold = false) {
    // A recovery wake can come before the next batch. A backwards clock
    // or a forced sync must still drain queued changes.
    if (batchCold && !force && now < this.nextAt && now >= this.batchAfter - this.settleMs && now < this.batchAfter)
      return { trees: [], paths: [] };
    // Collect cold siblings together. Busy paths retain their own deadlines.
    const cold = Math.min(this.cap, WINDOWS[0]!);
    let collectCold = false;
    if (batchCold && !force && now >= this.nextAt) {
      for (const e of this.queue.values()) {
        if (!e.tree && e.due <= now && e.due - e.first === cold) {
          collectCold = true;
          break;
        }
      }
    }
    const trees: string[] = [], memberPaths: string[] = [], coldPaths: string[] = [];
    this.nextDue = this.capAt = Infinity;
    for (const [p, r] of this.hot) if (now < r.last || now - r.last >= SECOND) this.hot.delete(p);
    for (const [p, e] of this.queue) {
      // After a quiet second the storm has passed. Publish its final state
      // without waiting out the old maximum window. Capacity-collapsed trees
      // still wait out their backoff window so wide churn cannot flush every tick.
      const hot = e.tree && !e.collapsed ? this.hot.get(p) : undefined;
      if (!force && now >= e.first && now < e.due && (!e.tree || e.collapsed || hot)
          && !(collectCold && !e.tree && e.due - e.first === cold)) {
        this.capAt = Math.min(this.capAt, e.first + this.cap);
        this.nextDue = Math.min(this.nextDue, e.due, hot ? hot.last + SECOND : Infinity);
        continue;
      }
      this.queue.delete(p);
      if (e.members) {
        this.members -= e.members.size;
        for (const member of e.members) memberPaths.push(member);
      } else (e.tree ? trees : coldPaths).push(p);
    }
    let paths = coldPaths;
    if (!force && batchCold && paths.length >= 64) {
      const counts = new Map<string, number>();
      const depthOf = (p: string) => {
        let d = 0;
        for (let i = 0; i < p.length; i++) if (p.charCodeAt(i) === 47) d++;
        return d;
      };
      for (const p of paths) {
        for (let a = p; a && a !== "/"; a = parent(a)) {
          counts.set(a, (counts.get(a) ?? 0) + 1);
        }
      }
      while (paths.length >= 64) {
        let best = "";
        let bestDepth = 1;
        let bestCount = 15;
        for (const [a, count] of counts) {
          if (count < 16) continue;
          const d = depthOf(a);
          if (d < 2) continue;
          if (d > bestDepth || (d === bestDepth && (count > bestCount || (count === bestCount && a.length > best.length)))) {
            best = a;
            bestDepth = d;
            bestCount = count;
          }
        }
        if (!best) break;
        if (!trees.some((t) => within(best, t))) trees.push(best);
        const next: string[] = [];
        for (const p of paths) {
          if (within(p, best)) {
            for (let a = p; a && a !== "/"; a = parent(a)) {
              const c = (counts.get(a) ?? 0) - 1;
              if (c <= 0) counts.delete(a);
              else counts.set(a, c);
            }
          } else {
            next.push(p);
          }
        }
        paths = next;
      }
    }
    if (memberPaths.length) {
      if (trees.length) {
        for (const p of memberPaths) {
          if (!trees.some((t) => within(p, t))) paths.push(p);
        }
      } else {
        for (const p of memberPaths) paths.push(p);
      }
    }
    if (force) this.batchAfter = 0;
    else if (batchCold && (trees.length || paths.length)) this.batchAfter = now + this.settleMs;
    return { trees, paths };
  }
}
