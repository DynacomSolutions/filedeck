import { MountIndex } from "./mount-index.ts";

/**
 * Counts change events per top folder: the first `depth` parts of the path under the mount that holds it. It is a hot path (one call per event
 * while somebody reads the pressure), so it does string work only and keeps at most `max` folders per interval.
 */
export class PathCounter {
  private mounts = new MountIndex<string>();
  private counts = new Map<string, number>();
  private other = 0;

  constructor(private readonly depth: number, private readonly max = 5000) {}

  /** mount points of the machine (virtual paths); the longest match wins */
  setMounts(points: string[]): void {
    this.mounts = new MountIndex();
    for (const point of points) this.mounts.add(point, point);
  }

  /** The top folder of a path, or undefined when no mount holds it. */
  topFolder(p: string): { mount: string; folder: string } | undefined {
    const mount = this.mounts.find(p);
    if (!mount) return;
    let end = mount === "/" ? 0 : mount.length;
    for (let i = 0; i < this.depth; i++) {
      const next = p.indexOf("/", end + 1);
      if (next < 0) break; // the last part is the entry itself
      end = next;
    }
    return { mount, folder: p.slice(0, end) || "/" };
  }

  add(p: string | undefined): void {
    if (!p) return;
    const t = this.topFolder(p);
    if (!t) return;
    const n = this.counts.get(t.folder);
    if (n !== undefined) this.counts.set(t.folder, n + 1);
    else if (this.counts.size < this.max) this.counts.set(t.folder, 1);
    else this.other++;
  }

  /** The counts since the last call, with the mount that holds each folder. */
  take(): { folders: Map<string, { count: number; mount: string }>; other: number } {
    const folders = new Map<string, { count: number; mount: string }>();
    for (const [f, count] of this.counts) {
      const mount = this.topFolder(f)?.mount;
      if (mount !== undefined) folders.set(f, { count, mount });
    }
    const other = this.other;
    this.counts = new Map();
    this.other = 0;
    return { folders, other };
  }
}
