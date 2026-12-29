/*
 * filedeck-fanwatch: print every entry that changed on the given filesystems, one line each.
 *
 *   filedeck-fanwatch PATH...        PATH = any path on a local filesystem; the whole filesystem is watched
 *                                    Give every mount point that shows the filesystem (bind mounts too): an entry is reported
 *                                    under each of them that shows it (see "Mounts" below).
 *
 * Needs CAP_SYS_ADMIN (fanotify filesystem marks) and CAP_DAC_READ_SEARCH (open_by_handle_at). Linux 5.9 or newer;
 * 5.17 or newer gives the full output (FAN_RENAME and FAN_REPORT_TARGET_FID). No dependencies;
 * build: cc -O2 -static -o filedeck-fanwatch filedeck-fanwatch.c
 *
 * Settings (environment only, there are no options): FILEDECK_FANWATCH_CACHE = directory handles kept in the
 * path cache (default 16384, 0 = no cache).
 *
 * Output (stdout, one line each; in a path "\" is written "\\" and every byte below 0x20 or 0x7f as \xHH, so a
 * path never holds a TAB or a line break). KIND is one letter, DIR is "d" for a folder and "f" for anything else:
 *   KIND DIR PATH         an entry changed. KIND: C created, D deleted, M modified (an ongoing write), W closed
 *                         after writing, A attributes changed. An entry that is modified again within a second
 *                         is reported once, and once more when that second ends (nothing is dropped).
 *   R DIR NEW<TAB>OLD     an entry was renamed or moved: its new path, then its old path
 *   #caps K=V ...         which kernel features this run has (rename, target, unlimited), then the path cache size
 *   #ready N              N filesystems are watched
 *   #stats K=V ...        counters (events, hits, misses, opens, unresolved), printed every few seconds while events flow and before a #sync answer
 *   c PATH                PATH could not be watched (aliases of an already watched filesystem are not reported)
 *   !overflow             the kernel dropped events: everything watched must be rescanned
 *   #mounts               the mount table changed (poll on the mountinfo file reported it): the caller reads the mounts again
 *   #sync                 answer to a line on stdin: every event the kernel had queued by then has been printed above
 * Without FAN_RENAME (kernel before 5.17) a move is reported as D (old place) and C (new place).
 * Messages go to stderr. Exit status: 0 stdout closed, 1 usage or runtime error, 2 not permitted
 * (missing capability), 3 not supported (old kernel, or no filesystem could be marked).
 *
 * Mounts: one filesystem can be shown at many places (the mount of the whole filesystem and bind mounts of some of its
 * folders). A mount has a root: the folder of the filesystem that it shows ("/" for the whole filesystem; field 4 of
 * /proc/self/mountinfo, found with the mount id that name_to_handle_at gives for the PATH). The filesystem is marked once. The
 * helper knows each event's place in the filesystem ("rel", for example /repositories/.data/org/x), and reports it under every
 * given mount whose root is a path prefix of rel (whole path segments), as MOUNTPOINT + rel without the root. An entry that two
 * mounts show gives one line for each, one after the other. An entry that no given mount shows is not reported (counted as
 * "unresolved"). A move gives R where both places are shown by a mount, D where only the old place is, C where only the new one is.
 *
 * Finding rel: open_by_handle_at(MOUNTFD, handle) gives a descriptor of the folder whatever the mount fd shows. Measured on a real
 * kernel (tmpfs, 7.x, bind mounts of /data/one and /data/two): readlink(/proc/self/fd/N) gives the mount point plus the path below the
 * root for a folder inside the root of that mount. For a folder outside the root (the other bind, or a folder that only the whole
 * filesystem shows) the kernel cannot build a path through that mount, and it gives "/". So a path is taken only when it starts with
 * the mount's own mount point (this refuses "/") and, for a root other than "/", fstat of the descriptor and stat of the path name the
 * same inode. A mount that shows the whole filesystem (root "/") shows every folder, so it is tried first, then the others by the
 * length of their root. rel is then the root plus the rest of the path.
 *
 * Directory paths come from open_by_handle_at and are kept in a cache (fsid and handle to rel), so most events
 * need no system call to learn their place. The cache is dropped as a whole when a folder is renamed. A folder
 * that is deleted leaves it alone: it had no children, and its handle never names another folder.
 * An event inside a folder that was removed before the event was read has no place to name and is not reported
 * (counted as "unresolved"); the removal of that folder is reported.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/fanotify.h>
#include <signal.h>
#include <stdarg.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#if __SIZEOF_LONG__ != 8
#error "64-bit only (fanotify_mark takes a 64-bit mask)"
#endif

/* older kernel headers may lack these: the values are part of the kernel interface */
#ifndef FAN_RENAME
#define FAN_RENAME 0x10000000
#endif
#ifndef FAN_REPORT_TARGET_FID
#define FAN_REPORT_TARGET_FID 0x00001000
#endif
#ifndef FAN_REPORT_FID
#define FAN_REPORT_FID 0x00000200
#endif
#ifndef FAN_EVENT_INFO_TYPE_OLD_DFID_NAME
#define FAN_EVENT_INFO_TYPE_OLD_DFID_NAME 10
#define FAN_EVENT_INFO_TYPE_NEW_DFID_NAME 12
#endif

#define MAXFS 4096
#define FHMAX 128
#define SELF_MASK (FAN_DELETE_SELF | FAN_MOVE_SELF)
#define ENTRY_MASK (FAN_CREATE | FAN_DELETE | FAN_ATTRIB | FAN_MODIFY | FAN_CLOSE_WRITE)
#define BASE_MASK (ENTRY_MASK | SELF_MASK | FAN_ONDIR)
#define THROTTLE_MS 1000
#define THR_SLOTS 16384
#define THR_MASK (THR_SLOTS - 1)
#define PEND_POLL_MS 250
#define STATS_MS 5000
#define COALESCE_MS 100
#define MOUNTS_COALESCE_MS 500

/* A mount that is given on the command line or added live: where it is (target, as this process sees it) and which folder of the filesystem it shows (root). */
struct mnt {
	char *target;
	size_t tlen;
	char *root; /* "/" or a path without a trailing "/" */
	size_t rlen;
	int fd;
	char *arg; /* owned copy of the mount path: used to mark, remove, and name it in a message */
	int id; /* mount id (name_to_handle_at, mountinfo field 1), -1 when unknown */
	int bucket, next; /* root index, rebuilt after any change to this filesystem */
};
struct fsrec {
	int fsid[2];
	struct mnt *m; /* sorted: the root "/" first, then by the length of the root */
	int nm;
	int indexed;
	int marked;
	unsigned cache_gen;
	size_t max_rlen;
	int *buckets;
	uint64_t bmask;
};
static struct fsrec fss[MAXFS];
static int nfs;

/* ---- output: one buffer, written when it fills, when a batch of events ends and before a #sync answer ---- */

static char obuf[192 * 1024];
static size_t olen;

static void out_flush(void) {
	const char *s = obuf;
	size_t n = olen;
	olen = 0;
	while (n) {
		ssize_t w = write(1, s, n);
		if (w < 0) {
			if (errno == EINTR) continue;
			_exit(0); /* reader gone */
		}
		s += w;
		n -= (size_t)w;
	}
}

static void out(const char *s, size_t n) {
	if (olen + n > sizeof obuf) out_flush();
	memcpy(obuf + olen, s, n);
	olen += n;
}

/* a line is at most two escaped paths plus its head: 2 * 4 * PATH_MAX + 16 bytes */
#define LINE_MAX_BYTES (8 * PATH_MAX + 16)

static size_t put_path_n(char *buf, size_t n, const char *path, size_t len) {
	static const char hex[] = "0123456789abcdef";
	const unsigned char *p = (const unsigned char *)path;
	const unsigned char *end = p + len;
	while (p < end && n < LINE_MAX_BYTES - 6) {
		const unsigned char *run = p;
		size_t room = (LINE_MAX_BYTES - 6) - n;
		const unsigned char *lim = (size_t)(end - p) < room ? end : p + room;
		while (p < lim && *p >= 0x20 && *p != 0x7f && *p != '\\') p++;
		if (p > run) {
			size_t chunk = (size_t)(p - run);
			memcpy(buf + n, run, chunk);
			n += chunk;
			if (p >= end || n >= LINE_MAX_BYTES - 6) break;
		}
		unsigned char c = *p++;
		if (c == '\\') {
			buf[n++] = '\\';
			buf[n++] = '\\';
		} else {
			buf[n++] = '\\';
			buf[n++] = 'x';
			buf[n++] = hex[c >> 4];
			buf[n++] = hex[c & 15];
		}
	}
	return n;
}

static size_t put_path(char *buf, size_t n, const char *path) {
	return put_path_n(buf, n, path, strlen(path));
}

static unsigned long long n_emitted;

static void emit(char kind, int isdir, const char *path, const char *old) {
	/* Escape straight into the output batch. Leave room for two fully
	 * escaped paths, including the temporary terminator in put_path. */
	_Static_assert(sizeof obuf >= LINE_MAX_BYTES + 8, "output buffer too small");
	if (sizeof obuf - olen < LINE_MAX_BYTES + 8) out_flush();
	char *buf = obuf + olen;
	size_t n = 0;
	if (kind != 'c') n_emitted++;
	buf[n++] = kind;
	buf[n++] = ' ';
	if (kind != 'c') { buf[n++] = isdir ? 'd' : 'f'; buf[n++] = ' '; }
	n = put_path(buf, n, path);
	if (old) { buf[n++] = '\t'; n = put_path(buf, n, old); }
	buf[n++] = '\n';
	olen += n;
}

/* Emit one mount-mapped entry straight into obuf without an intermediate PATH_MAX copy. */
static int emit_mnt_rel(char kind, int isdir, const struct mnt *m, const char *rel, size_t rlen) {
	const char *suffix;
	size_t slen;
	if (m->rlen == 1) {
		if (rlen > 1) { suffix = rel; slen = rlen; }
		else { suffix = ""; slen = 0; }
	} else {
		if (rlen < m->rlen || memcmp(rel, m->root, m->rlen) != 0 || (rlen > m->rlen && rel[m->rlen] != '/')) return 0;
		suffix = rel + m->rlen;
		slen = rlen - m->rlen;
	}
	size_t tlen = m->tlen == 1 ? 0 : m->tlen;
	if (tlen + slen + 2 > PATH_MAX) return 0;
	if (sizeof obuf - olen < LINE_MAX_BYTES + 8) out_flush();
	char *buf = obuf + olen;
	size_t n = 0;
	n_emitted++;
	buf[n++] = kind;
	buf[n++] = ' ';
	buf[n++] = isdir ? 'd' : 'f';
	buf[n++] = ' ';
	if (tlen == 0 && slen == 0) {
		buf[n++] = '/';
	} else {
		if (tlen) n = put_path_n(buf, n, m->target, tlen);
		if (slen) n = put_path_n(buf, n, suffix, slen);
	}
	buf[n++] = '\n';
	olen += n;
	return 1;
}

static void emitf(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
static void emitf(const char *fmt, ...) {
	char buf[256];
	va_list ap;
	va_start(ap, fmt);
	int n = vsnprintf(buf, sizeof buf, fmt, ap);
	va_end(ap);
	if (n > 0) out(buf, (size_t)n < sizeof buf ? (size_t)n : sizeof buf - 1);
}

static long long now_ms(void) {
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/* ---- counters ---- */

static unsigned long long n_events, n_hits, n_misses, n_opens, n_unresolved;
static unsigned long long stats_sent[6];

static int stats_pending(void) {
	unsigned long long cur[6] = {n_events, n_hits, n_misses, n_opens, n_unresolved, n_emitted};
	return memcmp(cur, stats_sent, sizeof cur) != 0;
}

static void stats_emit(void) {
	unsigned long long cur[6] = {n_events, n_hits, n_misses, n_opens, n_unresolved, n_emitted};
	if (!memcmp(cur, stats_sent, sizeof cur)) return;
	memcpy(stats_sent, cur, sizeof cur);
	emitf("#stats events=%llu hits=%llu misses=%llu opens=%llu unresolved=%llu emitted=%llu\n", cur[0], cur[1], cur[2], cur[3], cur[4], cur[5]);
}

/* ---- filesystems ---- */

static int find_fs(const int *fsid) {
	/* Resolve and emit both ask for this id. Recheck the full id on every
	 * hit so a collision or a live change of the mount table is harmless. */
	static int recent[MAXFS];
	unsigned slot = ((unsigned)fsid[0] * 31u + (unsigned)fsid[1] * 2u) % MAXFS;
	int hit = recent[slot];
	if (hit < nfs && !memcmp(fss[hit].fsid, fsid, sizeof fss[hit].fsid)) return hit;
	for (int i = 0; i < nfs; i++)
		if (!memcmp(fss[i].fsid, fsid, sizeof fss[i].fsid)) return recent[slot] = i;
	return -1;
}

/* the suffix of rel that a mount shows ("" for its root itself, else "/..."), or NULL when the mount does not show rel. Whole path segments only. */
static const char *mnt_shows(const struct mnt *m, const char *rel) {
	if (m->rlen == 1) return rel[1] ? rel : "";
	if (strncmp(rel, m->root, m->rlen) != 0 || (rel[m->rlen] != 0 && rel[m->rlen] != '/')) return NULL;
	return rel + m->rlen;
}

/* the path of rel under one mount (mount point + suffix), 0, or -1 when the mount does not show rel or the path is too long */
static int mnt_path(const struct mnt *m, const char *rel, char *dst, size_t cap) {
	const char *suffix = mnt_shows(m, rel);
	if (!suffix) return -1;
	size_t n = m->tlen == 1 ? 0 : m->tlen, k = strlen(suffix);
	if (n + k + 2 > cap) return -1;
	memcpy(dst, m->target, n);
	memcpy(dst + n, suffix, k + 1);
	if (!dst[0]) { dst[0] = '/'; dst[1] = 0; } /* a mount at "/" and the root of it */
	return 0;
}

/* mounts of one filesystem: the root "/" first (it shows every entry), then the shortest roots; the mount point breaks a tie */
static int mnt_cmp(const void *x, const void *y) {
	const struct mnt *a = x, *b = y;
	if (a->rlen != b->rlen) return a->rlen < b->rlen ? -1 : 1;
	return strcmp(a->target, b->target);
}

/* Index exact roots with a power-of-two bucket table so prefix lookups use a
 * bitmask and stop once len exceeds max_rlen. Build in reverse order so
 * identical roots retain their target order. */
static uint64_t hash64(const void *p, size_t n, uint64_t h);
static void index_roots(struct fsrec *f) {
	size_t bcap = 4;
	while (bcap < (size_t)f->nm * 2) bcap <<= 1;
	int *buckets = realloc(f->buckets, bcap * sizeof *buckets);
	if (!buckets) {
		/* Fallback: keep per-mount buckets if allocation fails */
		free(f->buckets);
		f->buckets = NULL;
		f->bmask = 0;
		f->max_rlen = 0;
		for (int i = 0; i < f->nm; i++) {
			f->m[i].bucket = -1;
			if (f->m[i].rlen > f->max_rlen) f->max_rlen = f->m[i].rlen;
		}
		for (int i = f->nm - 1; i >= 0; i--) {
			struct mnt *m = &f->m[i];
			int b = (int)(hash64(m->root, m->rlen, 0) % (size_t)f->nm);
			m->next = f->m[b].bucket;
			f->m[b].bucket = i;
		}
		f->indexed = 1;
		return;
	}
	f->buckets = buckets;
	f->bmask = (uint64_t)(bcap - 1);
	for (size_t i = 0; i < bcap; i++) f->buckets[i] = -1;
	f->max_rlen = 0;
	for (int i = f->nm - 1; i >= 0; i--) {
		struct mnt *m = &f->m[i];
		if (m->rlen > f->max_rlen) f->max_rlen = m->rlen;
		size_t b = (size_t)(hash64(m->root, m->rlen, 0) & f->bmask);
		m->next = f->buckets[b];
		f->buckets[b] = i;
	}
	f->indexed = 1;
}

/* Report one entry under every mount of its filesystem that shows it. Nothing is reported when no mount does (counted as unresolved). */
static int emit_vis_fs(char kind, int isdir, int fi, const char *rel, size_t rlen) {
	int n = 0;
	struct fsrec *f = fi >= 0 ? &fss[fi] : NULL;
	if (f && f->nm == 1) {
		n = emit_mnt_rel(kind, isdir, f->m, rel, rlen);
	} else if (f && f->nm > 1) {
		if (!f->indexed) index_roots(f);
		/* Visit "/" then each longer component prefix up to max_rlen, in mnt_cmp order. */
		size_t limit = rlen < f->max_rlen ? rlen : f->max_rlen;
		uint64_t h = 0;
		for (size_t len = 1; len <= limit; len++) {
			h = (h ^ (unsigned char)rel[len - 1]) * 1099511628211ULL;
			if (len > 1 && len < rlen && rel[len] != '/') continue;
			int i = f->buckets ? f->buckets[h & f->bmask] : f->m[h % (size_t)f->nm].bucket;
			for (; i >= 0; i = f->m[i].next) {
				if (f->m[i].rlen != len) continue;
				n += emit_mnt_rel(kind, isdir, &f->m[i], rel, rlen);
			}
		}
	}
	if (!n) n_unresolved++;
	return n;
}

static int emit_vis(char kind, int isdir, const int *fsid, const char *rel) {
	return emit_vis_fs(kind, isdir, find_fs(fsid), rel, strlen(rel));
}

/* A move: R under a mount that shows both places, D under one that shows only the old place, C under one that shows only the new place. */
static void emit_move(int isdir, const int *nfsid, const char *newrel, const int *ofsid, const char *oldrel) {
	int fn = find_fs(nfsid), fo = find_fs(ofsid), n = 0;
	char np[PATH_MAX], op[PATH_MAX];
	if (fn < 0 || fn != fo) { /* (a rename never crosses filesystems: this is for a record that names two) */
		emit_vis('C', isdir, nfsid, newrel);
		emit_vis('D', isdir, ofsid, oldrel);
		return;
	}
	for (int i = 0; i < fss[fn].nm; i++) {
		int vn = mnt_path(&fss[fn].m[i], newrel, np, sizeof np) == 0, vo = mnt_path(&fss[fn].m[i], oldrel, op, sizeof op) == 0;
		if (vn && vo) emit('R', isdir, np, op);
		else if (vn) emit('C', isdir, np, NULL);
		else if (vo) emit('D', isdir, op, NULL);
		n += vn || vo;
	}
	if (!n) n_unresolved++;
}

/* a path that shows rel now, for a look at the entry itself: the first mount that shows it */
static int first_path(const int *fsid, const char *rel, char *dst, size_t cap) {
	int fi = find_fs(fsid);
	if (fi < 0) return -1;
	for (int i = 0; i < fss[fi].nm; i++)
		if (mnt_path(&fss[fi].m[i], rel, dst, cap) == 0) return 0;
	return -1;
}

/* ---- mounts: root and mount point of each mount, from /proc/self/mountinfo ---- */

struct mi { int id; char *root; char *mp; };
static struct mi *mis;
static size_t nmis;

/* "\040" and the like (the kernel writes a space, a tab, a line break and a backslash so) */
static void mi_unescape(char *s) {
	char *w = s;
	for (; *s; s++) {
		if (s[0] == '\\' && s[1] >= '0' && s[1] <= '3' && s[2] >= '0' && s[2] <= '7' && s[3] >= '0' && s[3] <= '7') {
			*w++ = (char)(((s[1] - '0') << 6) | ((s[2] - '0') << 3) | (s[3] - '0'));
			s += 3;
		} else *w++ = *s;
	}
	*w = 0;
}

static void mi_load(void) {
	FILE *f = fopen("/proc/self/mountinfo", "re");
	if (!f) {
		fprintf(stderr, "filedeck-fanwatch: cannot read /proc/self/mountinfo (%s): every mount is taken to show its whole filesystem\n", strerror(errno));
		return;
	}
	char *line = NULL;
	size_t cap = 0, capmis = 0;
	while (getline(&line, &cap, f) > 0) {
		int id, off = 0;
		char *root = malloc(strlen(line) + 1), *mp = malloc(strlen(line) + 1);
		/* id parent major:minor root mountpoint options ... (root and mountpoint hold no space: a space is written \040) */
		if (root && mp && sscanf(line, "%d %*d %*d:%*d %s %s%n", &id, root, mp, &off) >= 3) {
			if (nmis == capmis) {
				size_t ncap = capmis ? capmis * 2 : 256;
				struct mi *grown = realloc(mis, ncap * sizeof *mis);
				if (!grown) { free(root); free(mp); break; } /* what was read so far stays in `mis` and is freed by mi_free */
				mis = grown;
				capmis = ncap;
			}
			mi_unescape(root);
			mi_unescape(mp);
			mis[nmis++] = (struct mi){id, root, mp};
		} else {
			free(root);
			free(mp);
		}
	}
	free(line);
	fclose(f);
}

static void mi_free(void) {
	for (size_t i = 0; i < nmis; i++) { free(mis[i].root); free(mis[i].mp); }
	free(mis);
	mis = NULL;
	nmis = 0;
}

static void mnt_free(struct mnt *m) {
	if (m->fd >= 0) close(m->fd);
	free(m->target);
	free(m->root);
	free(m->arg);
}

/* Add a mount (an open directory of it) to a filesystem. 1 added, 0 that mount is in it already, -1 no memory or no usable path. */
static int fs_add(struct fsrec *f, int fd, const char *arg, int id) {
	for (int i = 0; i < f->nm; i++)
		if ((id >= 0 && f->m[i].id == id) || (f->m[i].arg && strcmp(f->m[i].arg, arg) == 0)) return 0;
	const struct mi *mi = NULL;
	for (size_t i = 0; id >= 0 && i < nmis && !mi; i++)
		if (mis[i].id == id) mi = &mis[i];
	struct mnt *grown = realloc(f->m, (size_t)(f->nm + 1) * sizeof *f->m);
	if (!grown) return -1;
	f->m = grown;
	struct mnt *m = &f->m[f->nm];
	memset(m, 0, sizeof *m);
	if (mi) {
		m->target = strdup(mi->mp);
		m->root = strdup(mi->root);
	} else {
		/* mount not known: it is taken to show the whole filesystem, under the path that the descriptor has now (what the older helper did) */
		char link[64], p[PATH_MAX];
		snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
		ssize_t n = readlink(link, p, sizeof p - 1);
		m->target = strdup(n > 0 ? (p[n] = 0, p) : arg);
		m->root = strdup("/");
	}
	m->arg = strdup(arg);
	if (!m->target || !m->root || !m->arg) { free(m->target); free(m->root); free(m->arg); return -1; }
	m->tlen = strlen(m->target);
	m->rlen = strlen(m->root);
	if (!m->tlen || !m->rlen) { free(m->target); free(m->root); free(m->arg); return -1; }
	m->fd = fd;
	m->id = id;
	f->nm++;
	f->indexed = 0;
	return 1;
}

/* ---- directory path cache: (fsid, handle) -> path, 4-way sets, the least recently used way is replaced ---- */

#define WAYS 4
#define KEYMAX (8 + 4 + FHMAX)
struct cent {
	uint64_t h;
	unsigned tick;
	unsigned gen; /* valid only while equal to cache_gen (global overflow reset) */
	unsigned fs_gen; /* valid only while equal to fss[fi].cache_gen (per-filesystem reset) */
	short fi; /* owning filesystem index for O(1) stale-slot reclamation */
	unsigned short klen;
	unsigned short plen;
	unsigned char gone; /* 1 = proven-unlinked handle (open fd with fstat st_nlink == 0); survives dir renames */
	unsigned char key[KEYMAX];
	char *path;
};
static struct cent *cache;
static size_t cache_sets;
static size_t cache_mask;
static unsigned cache_gen = 1, next_fs_gen = 1, cache_tick;

static void cache_clear(void);

static unsigned alloc_fs_gen(void) {
	if (++next_fs_gen == 0) {
		cache_clear();
		next_fs_gen = 1;
		for (int i = 0; i < nfs; i++) fss[i].cache_gen = next_fs_gen++;
	}
	return next_fs_gen;
}

static inline unsigned fs_cache_gen(int fi) {
	if (fi < 0 || fi >= nfs) return cache_gen;
	if (!fss[fi].cache_gen) fss[fi].cache_gen = alloc_fs_gen();
	return fss[fi].cache_gen;
}

static uint64_t hash64(const void *p, size_t n, uint64_t h) {
	const unsigned char *s = p;
	for (size_t i = 0; i < n; i++) { h ^= s[i]; h *= 1099511628211ULL; }
	return h;
}

static size_t key_make(unsigned char *key, const int *fsid, const struct file_handle *fh) {
	memcpy(key, fsid, 8);
	memcpy(key + 8, &fh->handle_type, 4);
	memcpy(key + 12, fh->f_handle, fh->handle_bytes);
	return 12 + fh->handle_bytes;
}

static void cache_init(size_t entries) {
	if (entries < WAYS) return;
	cache_sets = entries / WAYS;
	cache_mask = (cache_sets & (cache_sets - 1)) == 0 ? cache_sets - 1 : 0;
	cache = calloc(cache_sets * WAYS, sizeof *cache);
	if (!cache) { cache_sets = 0; cache_mask = 0; }
}

static inline struct cent *cache_set(uint64_t h) {
	size_t idx = cache_mask ? (size_t)(h & cache_mask) : (size_t)(h % cache_sets);
	return cache + idx * WAYS;
}

/*
 * A matching entry with a NULL path returns "" and says "no mount shows this folder": it is gone (its handle never names another folder), or every given mount was
 * asked and none shows it. Without it each later event in that folder would ask every mount again (a tree removed with 40 binds: about
 * 120 system calls per event). It is dropped when a folder on that filesystem is renamed, or when events overflow / mounts change.
 */
static inline int cent_live(const struct cent *e) {
	if (e->gen != cache_gen) return 0;
	if (e->gone) return 1;
	if (e->fi >= 0 && e->fi < nfs) return fss[e->fi].cache_gen == e->fs_gen;
	return 1;
}

static const char *cache_lookup_h(unsigned fgen, const unsigned char *key, size_t klen, uint64_t h, size_t *out_plen) {
	if (!cache_sets) return NULL;
	struct cent *s = cache_set(h);
	for (int i = 0; i < WAYS; i++)
		if (s[i].gen == cache_gen && (s[i].gone || s[i].fs_gen == fgen) && s[i].h == h && s[i].klen == klen && !memcmp(s[i].key, key, klen)) {
			s[i].tick = ++cache_tick;
			if (out_plen) *out_plen = s[i].plen;
			return s[i].path ? s[i].path : "";
		}
	return NULL;
}

static const char *cache_lookup(unsigned fgen, const unsigned char *key, size_t klen) {
	if (!cache_sets) return NULL;
	return cache_lookup_h(fgen, key, klen, hash64(key, klen, 14695981039346656037ULL), NULL);
}

/* the path of a known folder, NULL when it is not in the cache or is cached as "no mount shows it" */
static const char *cache_get(int fi, const unsigned char *key, size_t klen) {
	const char *p = cache_lookup(fs_cache_gen(fi), key, klen);
	return p && *p ? p : NULL;
}

static void cache_put_h(int fi, unsigned fgen, const unsigned char *key, size_t klen, uint64_t h, const char *path, size_t plen, int gone) {
	if (!cache_sets) return;
	struct cent *s = cache_set(h), *v = NULL;
	for (int i = 0; i < WAYS && !v; i++)
		if (s[i].gen == cache_gen && (s[i].gone || s[i].fs_gen == fgen) && s[i].h == h && s[i].klen == klen && !memcmp(s[i].key, key, klen)) v = &s[i];
	for (int i = 0; i < WAYS && !v; i++)
		if (!cent_live(&s[i])) v = &s[i]; /* an empty, globally dropped, or fs-invalidated way */
	if (!v) {
		v = &s[0];
		for (int i = 1; i < WAYS; i++)
			if ((int)(s[i].tick - v->tick) < 0) v = &s[i]; /* the least recently used */
	}
	/* A matching slot with a NULL path is a negative hit. Deleted
	 * handles need no per-entry string allocation, even on a cold miss. */
	char *copy = NULL;
	if (plen) {
		copy = malloc(plen + 1);
		if (!copy) return;
		memcpy(copy, path, plen + 1);
	}
	free(v->path);
	v->path = copy;
	v->h = h;
	v->fi = (short)fi;
	v->klen = (unsigned short)klen;
	v->plen = (unsigned short)plen;
	v->gone = (unsigned char)(gone && !plen);
	memcpy(v->key, key, klen);
	v->gen = cache_gen;
	v->fs_gen = fgen;
	v->tick = ++cache_tick;
}

static void __attribute__((unused)) cache_put(const unsigned char *key, size_t klen, const char *path) {
	if (!cache_sets) return;
	int fsid_k[2];
	int fi = -1;
	if (klen >= sizeof fsid_k) {
		memcpy(fsid_k, key, sizeof fsid_k);
		fi = find_fs(fsid_k);
	}
	cache_put_h(fi, fs_cache_gen(fi), key, klen, hash64(key, klen, 14695981039346656037ULL), path, strlen(path), 0);
}

/* Drop all cached paths across every filesystem (on kernel queue overflow; memory is freed lazily on reuse). */
static void cache_clear(void) {
	if (++cache_gen == 0) {
		cache_gen = 1;
		for (size_t i = 0; i < cache_sets * WAYS; i++) cache[i].gen = 0;
	}
}

/* Drop cached paths for one filesystem only (O(1) generation bump; other filesystems stay warm). */
static void cache_clear_fs(const int *fsid) {
	int fi = find_fs(fsid);
	if (fi < 0) { cache_clear(); return; }
	fss[fi].cache_gen = alloc_fs_gen();
}

#define SHOWN 0 /* resolve_open: the place was found */
#define NOT_HERE 1 /* this mount does not show the folder (a final answer for this mount) */
#define TRY_AGAIN (-1) /* an error that may pass (no memory, no descriptor, a race): nothing is cached */
#define GONE (-2) /* ESTALE/ENOENT: no mount shows it right now; stops asking other mounts, cached for this fs_gen */
#define PROVEN_GONE (-3) /* open fd with fstat st_nlink == 0: permanently unlinked; survives per-fs dir renames */

/*
 * Place in the filesystem ("rel": "/" or a path from the filesystem's top) of the directory a file handle names, found through one mount.
 * Returns SHOWN, NOT_HERE, GONE or TRY_AGAIN. A deleted folder (ESTALE, or a path that ends in " (deleted)") ends the search at once:
 * asking the other mounts gives the same answer.
 */
static void proc_fd_path(char *dst, int fd) {
	static const char pre[] = "/proc/self/fd/";
	memcpy(dst, pre, sizeof pre - 1);
	char tmp[16];
	int n = 0;
	unsigned u = (unsigned)fd;
	do {
		tmp[n++] = (char)('0' + (u % 10));
		u /= 10;
	} while (u);
	char *out = dst + (sizeof pre - 1);
	while (n--) *out++ = tmp[n];
	*out = '\0';
}

static int resolve_open(const struct mnt *m, struct file_handle *fh, char *dst, size_t cap) {
	n_opens++;
	int fd = open_by_handle_at(m->fd, fh, O_PATH | O_CLOEXEC);
	if (fd < 0) return errno == ESTALE || errno == ENOENT ? GONE : TRY_AGAIN;
	char link[32], p[PATH_MAX];
	proc_fd_path(link, fd);
	ssize_t n = readlink(link, p, sizeof p - 1);
	int ret = SHOWN;
	if (n <= 0) ret = TRY_AGAIN;
	else {
		p[n] = 0;
		if (n > 10 && !strcmp(p + n - 10, " (deleted)")) {
			struct stat st;
			if (fstat(fd, &st) != 0) ret = TRY_AGAIN;
			else if (st.st_nlink == 0) ret = PROVEN_GONE;
		}
	}
	/* the path must lie under the mount point of this mount (a folder outside the mount's root has no path through it) */
	const char *sub = p;
	if (ret == SHOWN && m->tlen > 1) {
		if (strncmp(p, m->target, m->tlen) || (p[m->tlen] != 0 && p[m->tlen] != '/')) ret = NOT_HERE;
		sub = p + m->tlen;
	} else if (ret == SHOWN && !p[1]) sub = p + 1; /* a mount at "/", and its top */
	if (ret == SHOWN && m->rlen > 1) { /* the path must be this very folder */
		struct stat a, b;
		if (fstat(fd, &a) != 0 || stat(p, &b) != 0) ret = TRY_AGAIN;
		else if (a.st_dev != b.st_dev || a.st_ino != b.st_ino) ret = NOT_HERE;
	}
	close(fd);
	if (ret != SHOWN) return ret;
	size_t k = strlen(sub), r = m->rlen == 1 ? 0 : m->rlen;
	if (r + k + 2 > cap) return TRY_AGAIN;
	memcpy(dst, m->root, r);
	memcpy(dst + r, sub, k + 1);
	if (!dst[0]) { dst[0] = '/'; dst[1] = 0; }
	return SHOWN;
}

static int resolve_h(int fi, const unsigned char *key, size_t klen, uint64_t h, struct file_handle *fh, char *dst, size_t cap, size_t *out_len) {
	unsigned fgen = fs_cache_gen(fi);
	size_t plen = 0;
	const char *hit = cache_lookup_h(fgen, key, klen, h, &plen);
	if (hit) {
		n_hits++;
		if (!plen || plen >= cap) return -1; /* "" is "no mount shows it" */
		memcpy(dst, hit, plen + 1);
		if (out_len) *out_len = plen;
		return 0;
	}
	n_misses++;
	int shown = 0, gone = 0, proven_gone = 0, again = 0;
	for (int i = 0; i < fss[fi].nm && !shown && !gone; i++) {
		int r = resolve_open(&fss[fi].m[i], fh, dst, cap);
		if (r == SHOWN) shown = 1;
		else if (r == PROVEN_GONE) { gone = 1; proven_gone = 1; }
		else if (r == GONE) gone = 1;
		else if (r == TRY_AGAIN) again = 1;
	}
	if (shown) {
		size_t n = strlen(dst);
		cache_put_h(fi, fgen, key, klen, h, dst, n, 0);
		if (out_len) *out_len = n;
		return 0;
	}
	if (gone || !again) cache_put_h(fi, fgen, key, klen, h, "", 0, proven_gone); /* final: proven_gone (permanent), or gone/not-here (scoped to fs_gen) */
	return -1;
}

static int resolve(const int *fsid, struct file_handle *fh, char *dst, size_t cap) {
	if (fh->handle_bytes > FHMAX) return -1;
	int fi = find_fs(fsid);
	if (fi < 0) return -1;
	unsigned char key[KEYMAX];
	size_t klen = key_make(key, fsid, fh);
	uint64_t h = hash64(key, klen, 14695981039346656037ULL);
	return resolve_h(fi, key, klen, h, fh, dst, cap, NULL);
}

/* ---- modify throttle: an entry modified again within THROTTLE_MS is reported once now and once when the second ends ---- */

struct thr {
	uint64_t key;
	long long last;
	long long due; /* when the held report is made (0 = none held) */
	int isdir;
	int fsid[2];
	char *path; /* the entry's place in its filesystem */
};
static struct thr thr[THR_SLOTS];
static int npend;
/* Earliest possible deadline. A collision/close can leave it early, never late.
 * Under a steady stream of reads avoid sweeping all THR_SLOTS on every poll. */
static long long thr_next;

static void thr_release(struct thr *t) {
	if (t->due) npend--;
	t->due = 0;
	free(t->path);
	t->path = NULL;
}

static void thr_flush(long long now, int force) {
	if (!npend || (!force && now < thr_next)) return;
	thr_next = 0;
	for (int i = 0; i < THR_SLOTS && npend; i++) {
		struct thr *t = &thr[i];
		if (!t->due) continue;
		if (!force && t->due > now) {
			if (!thr_next || t->due < thr_next) thr_next = t->due;
			continue;
		}
		emit_vis('M', t->isdir, t->fsid, t->path);
		t->last = now;
		thr_release(t);
	}
}

/* true when this modify is reported now; false when it is held (the report is made later by thr_flush) */
static int thr_modify(uint64_t key, long long now, int isdir, const int *fsid, const char *path) {
	struct thr *t = &thr[key & THR_MASK];
	if (t->key == key && t->last && now - t->last < THROTTLE_MS) {
		if (!t->due) {
			t->path = strdup(path);
			if (!t->path) return 1;
			t->isdir = isdir;
			memcpy(t->fsid, fsid, sizeof t->fsid);
			t->due = t->last + THROTTLE_MS;
			if (!npend || t->due < thr_next) thr_next = t->due;
			npend++;
		}
		return 0;
	}
	if (t->key != key && t->due) { /* another entry takes the slot: its held report is made first */
		emit_vis('M', t->isdir, t->fsid, t->path);
		thr_release(t);
	}
	if (t->due) thr_release(t); /* the window ended: this report takes the held one's place */
	t->key = key;
	t->last = now;
	return 1;
}

/* the entry is about to be renamed: its held modify report is made now, under the old name, before the rename line */
static void thr_emit(uint64_t key) {
	if (!npend) return;
	struct thr *t = &thr[key & THR_MASK];
	if (t->key == key && t->due) {
		emit_vis('M', t->isdir, t->fsid, t->path);
		thr_release(t);
	}
}

/* a close or a delete makes a held modify report unnecessary */
static void thr_done(uint64_t key) {
	if (!npend) return;
	struct thr *t = &thr[key & THR_MASK];
	if (t->key == key && t->due) thr_release(t);
}

/* ---- events ---- */

static int caps_target, caps_rename;

struct rec {
	int have;
	int fsid[2];
	struct file_handle *fh;
	const char *name; /* NULL for a record without a name */
};

static void rec_read(struct rec *r, const struct fanotify_event_info_header *h) {
	const char *rend = (const char *)h + h->len;
	struct fanotify_event_info_fid *f = (void *)h;
	/* the record must hold the fid header, the handle's own header and all the handle bytes before any of them is read */
	if (h->len < sizeof *f + sizeof(struct file_handle)) return;
	struct file_handle *fh = (void *)f->handle;
	if (fh->handle_bytes > FHMAX || (size_t)(rend - (const char *)fh->f_handle) < fh->handle_bytes) return;
	const char *name = NULL;
	if (h->info_type != FAN_EVENT_INFO_TYPE_FID && h->info_type != FAN_EVENT_INFO_TYPE_DFID) {
		const char *n = (const char *)fh->f_handle + fh->handle_bytes;
		if (n < rend) {
			if (!memchr(n, 0, (size_t)(rend - n))) return; /* a name that does not end inside its record is not read */
			name = n;
		}
	}
	r->have = 1;
	r->fh = fh;
	memcpy(r->fsid, &f->fsid, sizeof r->fsid);
	r->name = name;
}

static int saw_overflow;
static int saw_dir_change;

/* Place in its filesystem of the entry a record names: its directory's place and the name ("." and "" mean the directory itself). */
static int rec_path(const struct rec *r, char *dst, size_t cap) {
	if (!r->have) return -1;
	if (resolve(r->fsid, r->fh, dst, cap) < 0) return -1;
	if (!r->name || !*r->name || !strcmp(r->name, ".")) return 0;
	size_t n = strlen(dst), m = strlen(r->name);
	if (n + m + 2 > cap) return -1;
	if (!(n == 1 && dst[0] == '/')) dst[n++] = '/';
	memcpy(dst + n, r->name, m + 1);
	return 0;
}

static uint64_t rec_key(const struct rec *r) {
	unsigned char key[KEYMAX];
	size_t klen = key_make(key, r->fsid, r->fh);
	uint64_t h = hash64(key, klen, 14695981039346656037ULL);
	return r->name ? hash64(r->name, strlen(r->name), h ^ 0x9e3779b97f4a7c15ULL) : h;
}

static void handle_at(const struct fanotify_event_metadata *ev, long long batch_now) {
	n_events++;
	if (ev->mask & FAN_Q_OVERFLOW) {
		/* events were lost, among them renames of folders: no cached path can be trusted any more */
		cache_clear();
		saw_overflow = 1;
		out("!overflow\n", 10);
		return;
	}
	struct rec dfid = {0}, oldr = {0}, newr = {0}, fid = {0};
	const char *end = (const char *)ev + ev->event_len;
	for (const struct fanotify_event_info_header *h = (const void *)(ev + 1); (const char *)h + sizeof *h <= end;
	     h = (const void *)((const char *)h + h->len)) {
		if (h->len < sizeof *h || (const char *)h + h->len > end) break;
		switch (h->info_type) {
		case FAN_EVENT_INFO_TYPE_DFID_NAME:
		case FAN_EVENT_INFO_TYPE_DFID: rec_read(&dfid, h); break;
		case FAN_EVENT_INFO_TYPE_OLD_DFID_NAME: rec_read(&oldr, h); break;
		case FAN_EVENT_INFO_TYPE_NEW_DFID_NAME: rec_read(&newr, h); break;
		case FAN_EVENT_INFO_TYPE_FID: rec_read(&fid, h); break;
		}
	}
	int isdir = (ev->mask & FAN_ONDIR) != 0;
	if (isdir && (ev->mask & (FAN_CREATE | FAN_DELETE | FAN_RENAME | FAN_MOVED_FROM | FAN_MOVED_TO))) saw_dir_change = 1;
	long long t = 0;
	char path[PATH_MAX], old[PATH_MAX];

	/*
	 * A folder that moved or was removed itself. Handles carry a generation number, so a removed folder's entry can
	 * never name another folder: it stays until it is replaced (and a later event may still need it). A move is
	 * already handled by FAN_RENAME (or MOVED_*); only a kernel that reports neither relies on this one.
	 */
	if (ev->mask & SELF_MASK) {
		if (isdir && (ev->mask & FAN_MOVE_SELF) && !caps_rename) {
			if (fid.have) cache_clear_fs(fid.fsid);
			else cache_clear();
		}
		if (!(ev->mask & ENTRY_MASK)) return;
	}

	if (ev->mask & FAN_RENAME) {
		int ok_new = rec_path(&newr, path, sizeof path) == 0;
		int ok_old = rec_path(&oldr, old, sizeof old) == 0;
		if (isdir) {
			if (oldr.have) cache_clear_fs(oldr.fsid);
			if (newr.have && (!oldr.have || memcmp(oldr.fsid, newr.fsid, sizeof oldr.fsid) != 0)) cache_clear_fs(newr.fsid);
			if (!oldr.have && !newr.have) cache_clear();
		}
		if (ok_new && ok_old) {
			thr_emit(rec_key(&oldr));
			emit_move(isdir, newr.fsid, path, oldr.fsid, old);
		} else if (ok_new) emit_vis('C', isdir, newr.fsid, path); /* moved in from outside what is watched */
		else if (ok_old) emit_vis('D', isdir, oldr.fsid, old);
		else n_unresolved++;
		return;
	}
	if (ev->mask & (FAN_MOVED_FROM | FAN_MOVED_TO)) { /* kernels without FAN_RENAME */
		int ok = rec_path(&dfid, path, sizeof path) == 0;
		if (isdir) {
			if (dfid.have) cache_clear_fs(dfid.fsid);
			else cache_clear();
		}
		if (!ok) { n_unresolved++; return; }
		emit_vis((ev->mask & FAN_MOVED_FROM) ? 'D' : 'C', isdir, dfid.fsid, path);
		return;
	}
	if (!(ev->mask & ENTRY_MASK)) return;
	/* an entry event names its entry; a record without a name (an inode event) is not one of them */
	if (!dfid.name) return;

	unsigned char dkey[KEYMAX];
	size_t dklen = key_make(dkey, dfid.fsid, dfid.fh);
	uint64_t dh = hash64(dkey, dklen, 14695981039346656037ULL);
	size_t nlen = strlen(dfid.name);

	/* If a trailing modify is already owed, another pure modify in the same
	 * window cannot change the output. Avoid the handle lookup and path copies.
	 * Never fold creates, closes, deletes or moves into that trailing report. */
	uint64_t key = 0;
	if (ev->mask & FAN_MODIFY) {
		key = hash64(dfid.name, nlen, dh ^ 0x9e3779b97f4a7c15ULL);
		t = batch_now ? batch_now : now_ms();
		const struct thr *pending = &thr[key & THR_MASK];
		if ((ev->mask & ENTRY_MASK) == FAN_MODIFY && pending->key == key && pending->due > t) return;
	} else if (npend && (ev->mask & (FAN_CLOSE_WRITE | FAN_DELETE))) {
		key = hash64(dfid.name, nlen, dh ^ 0x9e3779b97f4a7c15ULL);
	}

	int fi = find_fs(dfid.fsid);
	size_t plen = 0;
	int resolved = fi >= 0 && resolve_h(fi, dkey, dklen, dh, dfid.fh, path, sizeof path, &plen) == 0;
	if (resolved && nlen > 0 && !(nlen == 1 && dfid.name[0] == '.')) {
		if (plen + nlen + 2 > sizeof path) resolved = 0;
		else {
			if (!(plen == 1 && path[0] == '/')) path[plen++] = '/';
			memcpy(path + plen, dfid.name, nlen + 1);
			plen += nlen;
		}
	}
	if (!resolved) {
		/* The folder holding the entry is gone already (a tree removed faster than it is read). A removed folder
		 * that was seen before is still in the cache under its own id, so its removal is reported all the same. */
		const char *seen = NULL;
		if ((ev->mask & FAN_DELETE) && isdir && fid.have) {
			unsigned char fkey[KEYMAX];
			seen = cache_get(find_fs(fid.fsid), fkey, key_make(fkey, fid.fsid, fid.fh));
		}
		if (!seen) { n_unresolved++; return; }
		emit_vis('D', 1, fid.fsid, seen);
		return;
	}
	/*
	 * The kernel merges queued events of one name into one event with the OR of their masks, so the order is lost. The order of one entry's life is
	 * create, then attribute, modify and close, then delete. When both create and delete are set it can have been either way round
	 * (create ... delete, or delete ... create): the entry as it is now tells which came last.
	 */
	int created = (ev->mask & FAN_CREATE) != 0, deleted = (ev->mask & FAN_DELETE) != 0;
	int delete_first = 0;
	if (created && deleted) {
		struct stat st;
		char here[PATH_MAX];
		delete_first = first_path(dfid.fsid, path, here, sizeof here) == 0 && fstatat(AT_FDCWD, here, &st, AT_SYMLINK_NOFOLLOW) == 0;
	}
	if (delete_first) { thr_done(key); emit_vis_fs('D', isdir, fi, path, plen); }
	if (created) {
		emit_vis_fs('C', isdir, fi, path, plen);
		/* a new folder: its place is known now, so its first event needs no lookup */
		if (isdir && fid.have && cache_sets) {
			unsigned char fkey[KEYMAX];
			size_t fklen = key_make(fkey, fid.fsid, fid.fh);
			cache_put_h(fi, fs_cache_gen(fi), fkey, fklen, hash64(fkey, fklen, 14695981039346656037ULL), path, plen, 0);
		}
	}
	if (ev->mask & FAN_ATTRIB) emit_vis_fs('A', isdir, fi, path, plen);
	if (ev->mask & FAN_MODIFY) {
		if (thr_modify(key, t, isdir, dfid.fsid, path)) emit_vis_fs('M', isdir, fi, path, plen);
	}
	if (ev->mask & FAN_CLOSE_WRITE) {
		thr_done(key);
		emit_vis_fs('W', isdir, fi, path, plen);
	}
	if (deleted && !delete_first) { thr_done(key); emit_vis_fs('D', isdir, fi, path, plen); }
}

static void __attribute__((unused)) handle(const struct fanotify_event_metadata *ev) {
	handle_at(ev, 0);
}

static int fail(int code, const char *msg, const char *arg) {
	fprintf(stderr, "filedeck-fanwatch: %s%s%s%s\n", msg, arg ? " (" : "", arg ? arg : "", arg ? ")" : "");
	return code;
}

/* The O_PATH descriptor pins the object selected by the caller. Reopen through its proc link, never through argv[i]. */
static int reopen_pinned(int pathfd, int isdir) {
	char link[64];
	snprintf(link, sizeof link, "/proc/self/fd/%d", pathfd);
	return open(link, (isdir ? O_RDONLY | O_DIRECTORY : O_RDONLY) | O_CLOEXEC);
}

static int mark_pinned(int fan, const struct mnt *m, unsigned long long mask) {
	char link[64];
	snprintf(link, sizeof link, "/proc/self/fd/%d", m->fd);
	return (int)syscall(SYS_fanotify_mark, fan, FAN_MARK_ADD | FAN_MARK_FILESYSTEM, mask, AT_FDCWD, link);
}

static int unmark_pinned(int fan, const struct mnt *m, unsigned long long mask) {
	char link[64];
	snprintf(link, sizeof link, "/proc/self/fd/%d", m->fd);
	return (int)syscall(SYS_fanotify_mark, fan, FAN_MARK_REMOVE | FAN_MARK_FILESYSTEM, mask, AT_FDCWD, link);
}

static int hex_val(char c) {
	if (c >= '0' && c <= '9') return c - '0';
	if (c >= 'a' && c <= 'f') return c - 'a' + 10;
	if (c >= 'A' && c <= 'F') return c - 'A' + 10;
	return -1;
}

static int unescape_path(char *dst, size_t cap, const char *src) {
	size_t n = 0;
	for (const char *p = src; *p; p++) {
		if (n + 1 >= cap) return -1;
		if (p[0] == '\\' && p[1] == '\\') {
			dst[n++] = '\\';
			p++;
		} else if (p[0] == '\\' && p[1] == 'x' && p[2] && p[3]) {
			int hi = hex_val(p[2]), lo = hex_val(p[3]);
			if (hi < 0 || lo < 0) return -1;
			dst[n++] = (char)((hi << 4) | lo);
			p += 3;
		} else {
			dst[n++] = *p;
		}
	}
	dst[n] = 0;
	return 0;
}

static int open_mount_path(const char *path, struct statfs *sf, int *mid) {
	int mfd = open(path, O_PATH | O_CLOEXEC);
	struct stat path_stat;
	int path_errno = 0;
	if (mfd >= 0 && (fstat(mfd, &path_stat) != 0 || (!S_ISREG(path_stat.st_mode) && !S_ISDIR(path_stat.st_mode)))) {
		fprintf(stderr, "filedeck-fanwatch: skipping special mount path %s\n", path);
		close(mfd);
		mfd = -1;
	} else if (mfd >= 0) {
		/* O_PATH never blocks, but open_by_handle_at needs a usable mount fd. */
		int usable = reopen_pinned(mfd, S_ISDIR(path_stat.st_mode));
		if (usable < 0) {
			path_errno = errno;
			close(mfd);
			mfd = -1;
		} else {
			close(mfd);
			mfd = usable;
		}
	}
	if (mfd < 0 || fstatfs(mfd, sf) < 0) {
		fprintf(stderr, "filedeck-fanwatch: skipping %s: %s\n", path, strerror(path_errno ? path_errno : errno));
		if (mfd >= 0) close(mfd);
		return -1;
	}
	*mid = -1;
	union { struct file_handle fh; char b[sizeof(struct file_handle) + FHMAX]; } mprobe;
	mprobe.fh.handle_bytes = FHMAX;
	if (name_to_handle_at(mfd, "", &mprobe.fh, mid, AT_EMPTY_PATH) != 0 && errno != EOVERFLOW) *mid = -1;
	return mfd;
}

static void mount_add_live(int fan, unsigned long long *mask, const char *path) {
	mi_load();
	struct statfs sf;
	int mid = -1;
	int mfd = open_mount_path(path, &sf, &mid);
	if (mfd < 0) {
		emit('c', 0, path, NULL);
		mi_free();
		return;
	}
	int fsid[2];
	memcpy(fsid, &sf.f_fsid, sizeof fsid);
	int fi = find_fs(fsid);
	int is_new = 0;
	if (fi < 0) {
		if (nfs >= MAXFS) {
			emit('c', 0, path, NULL);
			close(mfd);
			mi_free();
			return;
		}
		fi = nfs++;
		memset(&fss[fi], 0, sizeof fss[fi]);
		memcpy(fss[fi].fsid, fsid, sizeof fsid);
		fss[fi].cache_gen = alloc_fs_gen();
		is_new = 1;
	}
	int added = fs_add(&fss[fi], mfd, path, mid);
	if (added <= 0) {
		if (added < 0) emit('c', 0, path, NULL);
		close(mfd);
		if (is_new) { memset(&fss[fi], 0, sizeof fss[fi]); nfs--; }
		mi_free();
		return;
	}
	struct fsrec *f = &fss[fi];
	qsort(f->m, (size_t)f->nm, sizeof *f->m, mnt_cmp);
	if (!f->marked) {
		int marked = 0;
		for (int j = 0; j < f->nm && !marked; j++) {
			long rc = mark_pinned(fan, &f->m[j], *mask);
			if (rc < 0 && errno == EINVAL && caps_rename) {
				caps_rename = 0;
				*mask = (*mask & ~(unsigned long long)FAN_RENAME) | FAN_MOVED_FROM | FAN_MOVED_TO;
				fprintf(stderr, "filedeck-fanwatch: no FAN_RENAME: a move is reported as a delete and a create\n");
				rc = mark_pinned(fan, &f->m[j], *mask);
			}
			if (rc == 0) marked = 1;
			else fprintf(stderr, "filedeck-fanwatch: cannot watch %s: %s\n", f->m[j].arg, strerror(errno));
		}
		if (!marked) {
			for (int j = 0; j < f->nm; j++) {
				emit('c', 0, f->m[j].arg, NULL);
				mnt_free(&f->m[j]);
			}
			free(f->m);
			free(f->buckets);
			if (fi < nfs - 1) {
				fss[fi] = fss[nfs - 1];
				cache_clear();
			}
			memset(&fss[nfs - 1], 0, sizeof fss[nfs - 1]);
			nfs--;
			mi_free();
			return;
		}
		f->marked = 1;
	}
	if (!is_new) f->cache_gen = alloc_fs_gen();
	mi_free();
}

static void mount_remove_live(int fan, unsigned long long mask, const char *path) {
	for (int i = 0; i < nfs; ) {
		struct fsrec *f = &fss[i];
		int fs_removed = 0;
		for (int j = 0; j < f->nm; ) {
			if (f->m[j].arg && strcmp(f->m[j].arg, path) == 0) {
				if (f->nm == 1 && f->marked) (void)unmark_pinned(fan, &f->m[j], mask);
				mnt_free(&f->m[j]);
				for (int k = j + 1; k < f->nm; k++) f->m[k - 1] = f->m[k];
				f->nm--;
				f->indexed = 0;
				fs_removed = 1;
			} else {
				j++;
			}
		}
		if (f->nm == 0) {
			free(f->m);
			free(f->buckets);
			if (i < nfs - 1) fss[i] = fss[nfs - 1];
			memset(&fss[nfs - 1], 0, sizeof fss[nfs - 1]);
			nfs--;
			cache_clear();
		} else {
			if (fs_removed) f->cache_gen = alloc_fs_gen();
			i++;
		}
	}
}

static int fan_init(unsigned flags, unsigned *used) {
	*used = flags;
	return (int)syscall(SYS_fanotify_init, flags | FAN_CLASS_NOTIF | FAN_CLOEXEC | FAN_NONBLOCK, O_RDONLY | O_LARGEFILE);
}

int main(int argc, char **argv) {
	if (argc < 2) return fail(1, "usage: filedeck-fanwatch PATH...", NULL);
	prctl(PR_SET_PDEATHSIG, SIGTERM);
	/* the best format first; each refusal drops one feature and says so */
	static const struct { unsigned flags; int target, unlimited; } formats[] = {
		{FAN_REPORT_DFID_NAME | FAN_REPORT_FID | FAN_REPORT_TARGET_FID | FAN_UNLIMITED_QUEUE, 1, 1},
		{FAN_REPORT_DFID_NAME | FAN_REPORT_FID | FAN_REPORT_TARGET_FID, 1, 0},
		{FAN_REPORT_DFID_NAME | FAN_UNLIMITED_QUEUE, 0, 1},
		{FAN_REPORT_DFID_NAME, 0, 0},
	};
	int fan = -1, first_errno = 0, caps_unlimited = 0;
	for (size_t i = 0; i < sizeof formats / sizeof *formats && fan < 0; i++) {
		unsigned used;
		fan = fan_init(formats[i].flags, &used);
		if (fan >= 0) {
			caps_target = formats[i].target;
			caps_unlimited = formats[i].unlimited;
		} else if (!first_errno) first_errno = errno;
		if (fan < 0 && errno == ENOSYS) break;
	}
	if (fan < 0) {
		if (errno == EPERM) return fail(2, "not permitted: fanotify needs CAP_SYS_ADMIN and CAP_DAC_READ_SEARCH", strerror(errno));
		return fail(3, "fanotify_init failed (kernel 5.9 or newer is needed)", strerror(errno));
	}
	if (!caps_unlimited) fprintf(stderr, "filedeck-fanwatch: no unlimited event queue (%s): a burst may overflow the kernel queue\n", strerror(first_errno ? first_errno : EINVAL));
	if (!caps_target) fprintf(stderr, "filedeck-fanwatch: no target ids in events (kernel before 5.17): a new folder's path is looked up at its first event, not taken from the create event\n");
	unsigned long long mask = BASE_MASK | FAN_RENAME;
	caps_rename = 1;
	int denied = 0;
	mi_load();
	/* every path becomes one mount of its filesystem (a path given twice, or two paths of one mount, count once) */
	for (int i = 1; i < argc; i++) {
		struct statfs sf;
		int mid = -1;
		int mfd = open_mount_path(argv[i], &sf, &mid);
		if (mfd < 0) {
			emit('c', 0, argv[i], NULL);
			continue;
		}
		int fsid[2];
		memcpy(fsid, &sf.f_fsid, sizeof fsid);
		int fi = find_fs(fsid);
		if (fi < 0 && nfs < MAXFS) {
			fi = nfs++;
			memset(&fss[fi], 0, sizeof fss[fi]);
			memcpy(fss[fi].fsid, fsid, sizeof fsid);
			fss[fi].cache_gen = alloc_fs_gen();
		}
		int added = fi < 0 ? -1 : fs_add(&fss[fi], mfd, argv[i], mid);
		if (added < 0) emit('c', 0, argv[i], NULL);
		if (added <= 0) close(mfd);
	}
	int kept = 0;
	for (int i = 0; i < nfs; i++) {
		struct fsrec *f = &fss[i];
		if (!f->nm) continue;
		qsort(f->m, (size_t)f->nm, sizeof *f->m, mnt_cmp);
		/* is a handle of this filesystem openable? (CAP_DAC_READ_SEARCH) */
		union { struct file_handle fh; char b[sizeof(struct file_handle) + FHMAX]; } probe;
		int mount_id;
		probe.fh.handle_bytes = FHMAX;
		if (name_to_handle_at(f->m[0].fd, "", &probe.fh, &mount_id, AT_EMPTY_PATH) == 0) {
			int pfd = open_by_handle_at(f->m[0].fd, &probe.fh, O_PATH | O_CLOEXEC);
			if (pfd >= 0) close(pfd);
			else if (errno == EPERM) denied = 1;
		}
		/* the filesystem is marked once, through the first mount that accepts it (the mount of the whole filesystem when there is one) */
		int marked = 0;
		for (int j = 0; j < f->nm && !marked; j++) {
			long rc = mark_pinned(fan, &f->m[j], mask);
			if (rc < 0 && errno == EINVAL && caps_rename) {
				/* no FAN_RENAME (kernel before 5.17): moves are reported as a delete and a create */
				caps_rename = 0;
				mask = (mask & ~(unsigned long long)FAN_RENAME) | FAN_MOVED_FROM | FAN_MOVED_TO;
				fprintf(stderr, "filedeck-fanwatch: no FAN_RENAME: a move is reported as a delete and a create\n");
				rc = mark_pinned(fan, &f->m[j], mask);
			}
			if (rc == 0) marked = 1;
			else {
				if (errno == EPERM) denied = 1;
				fprintf(stderr, "filedeck-fanwatch: cannot watch %s: %s\n", f->m[j].arg, strerror(errno));
			}
		}
		if (!marked) {
			for (int j = 0; j < f->nm; j++) {
				emit('c', 0, f->m[j].arg, NULL);
				mnt_free(&f->m[j]);
			}
			free(f->m);
			free(f->buckets);
			f->m = NULL;
			f->buckets = NULL;
			f->nm = 0;
			continue;
		}
		f->marked = 1;
		if (kept != i) fss[kept] = *f;
		kept++;
	}
	nfs = kept;
	mi_free();
	if (denied) return fail(2, "not permitted: fanotify needs CAP_SYS_ADMIN and CAP_DAC_READ_SEARCH", NULL);
	if (!nfs) return fail(3, "no filesystem could be watched", NULL);
	size_t cache_n = 32768;
	const char *env = getenv("FILEDECK_FANWATCH_CACHE");
	if (env && *env) cache_n = (size_t)strtoul(env, NULL, 10);
	if (cache_n > 4u * 1024 * 1024) cache_n = 4u * 1024 * 1024;
	cache_init(cache_n);
	/* a mount change wakes the poll below (POLLPRI and POLLERR on the mount table file): no timer asks for it */
	const char *mpath = getenv("FILEDECK_FANWATCH_MOUNTINFO");
	int mfd = open(mpath && *mpath ? mpath : "/proc/self/mountinfo", O_RDONLY | O_CLOEXEC);
	if (mfd < 0) fprintf(stderr, "filedeck-fanwatch: cannot watch the mount table (%s): mount changes are not reported\n", strerror(errno));
	emitf("#caps rename=%d target=%d unlimited=%d cache=%zu mounts=%d update=1\n", caps_rename, caps_target, caps_unlimited, cache_sets * WAYS, mfd >= 0);
	emitf("#ready %d\n", nfs);
	out_flush();

	static char buf[256 * 1024] __attribute__((aligned(8)));
	static char inbuf[LINE_MAX_BYTES + 16];
	size_t inlen = 0;
	struct pollfd pfd[3] = {{.fd = fan, .events = POLLIN}, {.fd = 0, .events = POLLIN}, {.fd = mfd, .events = POLLPRI}};
	long long last_stats = now_ms();
	long long rate_win_start = 0;
	unsigned long long rate_win_events = 0;
	unsigned long long rate_prev_events = 0;
	int mounts_dirty = 0;
	long long mounts_due = 0;
	int pace_cap = caps_unlimited ? COALESCE_MS : 5;
	for (;;) {
		/* nothing pending and no counters to report: sleep until a descriptor has news */
		int wait = -1;
		int sp = stats_pending();
		long long loop_now = (mounts_dirty || sp) ? now_ms() : 0;
		if (npend) wait = PEND_POLL_MS;
		if (mounts_dirty) {
			long long left = mounts_due - loop_now;
			int mwait = left > 0 ? (int)left : 0;
			if (wait < 0 || mwait < wait) wait = mwait;
		}
		if (sp) {
			long long left = last_stats + STATS_MS - loop_now;
			int swait = left > 0 ? (int)left : 0;
			if (wait < 0 || swait < wait) wait = swait;
		}
		int r = poll(pfd, 3, wait);
		if (r < 0) {
			if (errno == EINTR) continue;
			return fail(1, "poll failed", strerror(errno));
		}
		if (pfd[2].fd >= 0 && (pfd[2].revents & (POLLPRI | POLLERR))) {
			if (!mounts_dirty) mounts_due = now_ms() + MOUNTS_COALESCE_MS;
			mounts_dirty = 1;
		}
		int want_sync = 0;
		if (pfd[1].fd >= 0 && (pfd[1].revents & (POLLIN | POLLHUP | POLLERR))) {
			/* commands from the parent: "add PATH", "del PATH", or "sync"; end of input just stops listening */
			ssize_t n = read(0, inbuf + inlen, sizeof inbuf - 1 - inlen);
			if (n > 0) {
				inlen += (size_t)n;
				inbuf[inlen] = 0;
				char *start = inbuf, *nl;
				while ((nl = memchr(start, '\n', (size_t)(inbuf + inlen - start))) != NULL) {
					*nl = 0;
					if (strncmp(start, "add ", 4) == 0) {
						char path[PATH_MAX];
						if (unescape_path(path, sizeof path, start + 4) == 0 && path[0])
							mount_add_live(fan, &mask, path);
					} else if (strncmp(start, "del ", 4) == 0) {
						char path[PATH_MAX];
						if (unescape_path(path, sizeof path, start + 4) == 0 && path[0])
							mount_remove_live(fan, mask, path);
					} else if (start[0]) {
						want_sync = 1;
					}
					start = nl + 1;
				}
				size_t rem = (size_t)(inbuf + inlen - start);
				if (rem && start != inbuf) memmove(inbuf, start, rem);
				inlen = rem;
				if (inlen >= sizeof inbuf - 1) inlen = 0;
			} else if (n == 0 || (errno != EINTR && errno != EAGAIN)) {
				pfd[1].fd = -1;
			}
		}
		/* read what the kernel has queued (the descriptor does not block): for a sync, all of it, before answering */
		long long now = now_ms();
		unsigned long long batch_start = n_events;
		int big_read = 0;
		saw_overflow = 0;
		saw_dir_change = 0;
		for (;;) {
			ssize_t len = read(fan, buf, sizeof buf);
			if (len < 0) {
				if (errno == EINTR) continue;
				if (errno == EAGAIN) break;
				return fail(1, "read failed", strerror(errno));
			}
			for (const struct fanotify_event_metadata *ev = (const void *)buf; FAN_EVENT_OK(ev, len); ev = FAN_EVENT_NEXT(ev, len)) {
				if (ev->vers != FANOTIFY_METADATA_VERSION) return fail(1, "fanotify metadata version mismatch", NULL);
				handle_at(ev, now);
				if (ev->fd >= 0) close(ev->fd);
			}
			if ((size_t)len >= sizeof buf / 2) big_read = 1;
			/* a short read emptied the queue: poll tells when more comes (a sync reads on until the queue answers EAGAIN, to be sure) */
			if (!want_sync && (size_t)len < sizeof buf / 2) break;
		}
		unsigned long long batch_events = n_events - batch_start;
		thr_flush(now, 0);
		if (mounts_dirty && (now >= mounts_due || want_sync)) {
			mounts_dirty = 0;
			mounts_due = 0;
			out("#mounts\n", 8);
		}
		if (now - last_stats >= STATS_MS) { last_stats = now; stats_emit(); }
		if (want_sync) {
			thr_flush(now, 1); /* held reports go out before the answer: the caller counts them as seen */
			stats_emit();
			out("#sync\n", 6);
		}
		out_flush();
		/* When events flow continuously, pause fanotify reads briefly while still
		 * watching stdin and mountinfo with 0 ms wakeup latency for commands.
		 * Mount-table POLLPRI bursts are coalesced so container mount churn does
		 * not defeat pacing or flood the parent with #mounts lines. */
		if (batch_events > 0) {
			if (rate_win_start == 0 || now - rate_win_start >= 100) {
				rate_prev_events = (rate_win_start != 0 && now - rate_win_start < 200) ? rate_win_events : 0;
				rate_win_start = now;
				rate_win_events = batch_events;
			} else {
				rate_win_events += batch_events;
			}
			unsigned long long recent_events = rate_prev_events + rate_win_events;
			int sustained = !want_sync && !saw_overflow && recent_events >= 256 &&
				(caps_unlimited || (!saw_dir_change && !big_read));
			if (sustained && pace_cap > 0) {
				int pace = pace_cap;
				if (npend && thr_next > now && thr_next - now < pace) pace = (int)(thr_next - now);
				if (mounts_dirty && mounts_due > now && mounts_due - now < pace) pace = (int)(mounts_due - now);
				long long pace_end = now + pace;
				while (pace > 0) {
					int pr = poll(&pfd[1], 2, pace);
					if (pr <= 0) {
						if (pr < 0 && errno == EINTR) {
							long long cur = now_ms();
							pace = cur < pace_end ? (int)(pace_end - cur) : 0;
							continue;
						}
						break;
					}
					if (pfd[2].fd >= 0 && (pfd[2].revents & (POLLPRI | POLLERR))) {
						if (!mounts_dirty) mounts_due = now_ms() + MOUNTS_COALESCE_MS;
						mounts_dirty = 1;
					}
					if (pfd[1].fd >= 0 && pfd[1].revents) break;
					long long cur = now_ms();
					if (mounts_dirty && cur >= mounts_due) break;
					pace = cur < pace_end ? (int)(pace_end - cur) : 0;
				}
			}
		}
	}
}
