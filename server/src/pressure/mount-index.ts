/** Longest whole-component match. The watcher does one lookup per event.
 * Build the index only when the mount table changes, never for event paths. */
export class MountIndex<T> {
  private children = new Map<string, MountIndex<T>>();
  private childList: { seg: Buffer; child: MountIndex<T> }[] = [];
  private value?: T;
  private lastPrefix = "";
  private lastValue?: T;

  add(path: string, value: T) {
    this.lastPrefix = "";
    this.lastValue = undefined;
    let node: MountIndex<T> = this;
    if (path !== "/") for (const name of path.slice(1).split("/")) {
      let child = node.children.get(name);
      if (!child) {
        child = new MountIndex<T>();
        node.children.set(name, child);
        node.childList.push({ seg: Buffer.from(name, "utf8"), child });
      }
      node = child;
    }
    node.value = value;
  }

  find(path: string): T | undefined {
    if (this.lastPrefix && path.startsWith(this.lastPrefix)) return this.lastValue;
    let node: MountIndex<T> = this;
    let match = node.value;
    let start = 1;
    let cacheEnd = -1;
    while (node.children.size && start < path.length) {
      const end = path.indexOf("/", start);
      const segEnd = end < 0 ? path.length : end;
      const child = node.children.get(end < 0 ? path.slice(start) : path.slice(start, end));
      if (!child) {
        if (segEnd > start) cacheEnd = segEnd;
        break;
      }
      node = child;
      if (node.value !== undefined) match = node.value;
      if (!node.children.size) {
        if (segEnd > start) cacheEnd = segEnd;
        break;
      }
      if (end < 0) break;
      start = end + 1;
    }
    if (cacheEnd > 0) {
      this.lastPrefix = path.slice(0, cacheEnd) + "/";
      this.lastValue = match;
    }
    return match;
  }

  /** Zero-allocation trie lookup for raw UTF-8/ASCII path buffers starting with `/`. */
  findBuf(buf: Buffer, start: number, end: number): T | undefined {
    let node: MountIndex<T> = this;
    let match = node.value;
    let pos = start + 1;
    while (node.childList.length && pos < end) {
      let segEnd = pos;
      while (segEnd < end && buf[segEnd] !== 0x2f) segEnd++;
      const segLen = segEnd - pos;
      let hit: MountIndex<T> | undefined;
      const list = node.childList;
      for (let i = 0; i < list.length; i++) {
        const entry = list[i]!;
        const sb = entry.seg;
        if (sb.length !== segLen) continue;
        if (segLen > 0 && buf[pos + segLen - 1] !== sb[segLen - 1]) continue;
        let eq = true;
        for (let j = 0; j < segLen - 1; j++) {
          if (buf[pos + j] !== sb[j]) { eq = false; break; }
        }
        if (eq) {
          hit = entry.child;
          break;
        }
      }
      if (!hit) break;
      node = hit;
      if (node.value !== undefined) match = node.value;
      if (segEnd >= end) break;
      pos = segEnd + 1;
    }
    return match;
  }
}
