/** Longest whole-component match. The watcher does one lookup per event.
 * Build the index only when the mount table changes, never for event paths. */
export class MountIndex<T> {
  private children = new Map<string, MountIndex<T>>();
  private value?: T;

  add(path: string, value: T) {
    let node: MountIndex<T> = this;
    if (path !== "/") for (const name of path.slice(1).split("/")) {
      let child = node.children.get(name);
      if (!child) node.children.set(name, child = new MountIndex<T>());
      node = child;
    }
    node.value = value;
  }

  find(path: string): T | undefined {
    let node: MountIndex<T> = this;
    let match = node.value;
    let start = 1;
    while (node.children.size && start < path.length) {
      const end = path.indexOf("/", start);
      const child = node.children.get(end < 0 ? path.slice(start) : path.slice(start, end));
      if (!child) break;
      node = child;
      if (node.value !== undefined) match = node.value;
      if (end < 0) break;
      start = end + 1;
    }
    return match;
  }
}
