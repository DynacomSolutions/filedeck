/*
 * Test only (fanwatch-unit.test.ts): feeds hand-made kernel events to the helper's own event code, with no kernel and no capability. The helper's source is
 * included, so the code under test is the shipped code. Folder paths come from the path cache, which the driver fills; nothing calls open_by_handle_at.
 *   fanwatch-unit SCENARIO [DIR]      prints what the helper would write to its output; DIR is a real folder for the scenarios that look at the entry
 */
#ifndef FANWATCH_SRC
#define FANWATCH_SRC "../native/filedeck-fanwatch.c"
#endif
/*
 * open_by_handle_at is replaced here by a fake that no kernel or capability is needed for: a handle that starts "DIRHGONE" is a deleted folder
 * (ESTALE), one that starts "DIRHOUTS" is a folder that no given mount shows (the descriptor is the root folder, whose path is outside every mount
 * of these scenarios), and any other handle is not openable (EBADF: an error that may pass). The calls are counted in `fake_opens`.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
static unsigned long long fake_opens;
static int dead_dir_fd = -1;
static const char *live_del_dir;
static int fake_open_by_handle_at(int mfd, struct file_handle *fh, int flags) {
	(void)mfd;
	fake_opens++;
	if (fh->handle_bytes == 8 && !memcmp(fh->f_handle, "DIRHLOST", 8)) return errno = ENOENT, -1;
	if (fh->handle_bytes == 8 && !memcmp(fh->f_handle, "DIRHGONE", 8)) return errno = ESTALE, -1;
	if (fh->handle_bytes == 8 && !memcmp(fh->f_handle, "DIRHDEAD", 8)) return dead_dir_fd >= 0 ? fcntl(dead_dir_fd, F_DUPFD_CLOEXEC, 0) : (errno = ESTALE, -1);
	if (fh->handle_bytes == 8 && !memcmp(fh->f_handle, "DIRHDELN", 8)) return live_del_dir ? open(live_del_dir, flags | O_PATH) : (errno = ENOENT, -1);
	if (fh->handle_bytes == 8 && !memcmp(fh->f_handle, "DIRHOUTS", 8)) return open("/", flags | O_PATH);
	return errno = EBADF, -1;
}
#define open_by_handle_at fake_open_by_handle_at
#define main fanwatch_main
#include FANWATCH_SRC
#undef main

struct R {
	int type;
	const char *name; /* NULL: no name */
	unsigned handle_bytes; /* what the handle header claims */
	unsigned handle_len; /* how many handle bytes the record really holds */
	int no_nul; /* the name has no terminating NUL inside the record */
	int alt; /* which handle: an index into HANDLES (0 = the primed folder) */
};

static const unsigned char DIRH[8] = "DIRHANDL";
static const unsigned char DIRH2[8] = "DIRHAND2";
static const unsigned char DIRH3[8] = "DIRHAND3";
static const unsigned char DIRH4[8] = "DIRHAND4";
static const unsigned char *const HANDLES[] = {DIRH, DIRH2, (const unsigned char *)"DIRHGONE", (const unsigned char *)"DIRHOUTS", (const unsigned char *)"DIRHNEWH", (const unsigned char *)"DIRHLOST", DIRH3, DIRH4, (const unsigned char *)"DIRHDEAD", (const unsigned char *)"DIRHDELN"};
static int fsid[2] = {1, 2};

static void prime_fs(const int fs[2], const char *path, const unsigned char *handle) {
	struct { unsigned handle_bytes; int handle_type; unsigned char b[8]; } h = {8, 1, {0}};
	memcpy(h.b, handle, 8);
	unsigned char key[KEYMAX];
	size_t klen = key_make(key, fs, (struct file_handle *)&h);
	cache_put(key, klen, path);
}
static void prime_h(const char *path, const unsigned char *handle) { prime_fs(fsid, path, handle); }
static void prime(const char *path) { prime_h(path, DIRH); }
static void prime2(const char *path) { prime_h(path, DIRH2); }

/* a mount of one filesystem: where it is and which folder of the filesystem it shows */
static void addm_fs(int fi, const char *target, const char *root) {
	struct fsrec *f = &fss[fi];
	f->m = realloc(f->m, (size_t)(f->nm + 1) * sizeof *f->m);
	f->m[f->nm] = (struct mnt){strdup(target), strlen(target), strdup(root), strlen(root), 99, strdup(target), f->nm, 0, 0};
	f->nm++;
	qsort(f->m, (size_t)f->nm, sizeof *f->m, mnt_cmp);
}
static void addm(const char *target, const char *root) { addm_fs(0, target, root); }

/* one event in a buffer of exactly its size, so a read past its end is a fault under AddressSanitizer */
static void feed_fs(const int fs[2], uint64_t mask, int nr, const struct R *r) {
	size_t total = sizeof(struct fanotify_event_metadata);
	size_t rl[8];
	for (int i = 0; i < nr; i++) {
		rl[i] = sizeof(struct fanotify_event_info_fid) + sizeof(struct file_handle) + r[i].handle_len + (r[i].name ? strlen(r[i].name) + (r[i].no_nul ? 0 : 1) : 0);
		total += rl[i];
	}
	unsigned char *buf = malloc(total);
	memset(buf, 0, total);
	struct fanotify_event_metadata *ev = (void *)buf;
	ev->event_len = (unsigned)total;
	ev->vers = FANOTIFY_METADATA_VERSION;
	ev->metadata_len = sizeof *ev;
	ev->mask = mask;
	ev->fd = FAN_NOFD;
	unsigned char *p = buf + sizeof *ev;
	for (int i = 0; i < nr; i++) {
		struct fanotify_event_info_fid *f = (void *)p;
		f->hdr.info_type = (unsigned char)r[i].type;
		f->hdr.len = (unsigned short)rl[i];
		memcpy(&f->fsid, fs, sizeof(int) * 2);
		struct file_handle *fh = (void *)f->handle;
		fh->handle_bytes = r[i].handle_bytes;
		fh->handle_type = 1;
		memcpy(fh->f_handle, HANDLES[r[i].alt], r[i].handle_len < 8 ? r[i].handle_len : 8);
		if (r[i].name) memcpy((char *)fh->f_handle + r[i].handle_len, r[i].name, strlen(r[i].name) + (r[i].no_nul ? 0 : 1));
		p += rl[i];
	}
	handle(ev);
	free(buf);
}
static void feed(uint64_t mask, int nr, const struct R *r) { feed_fs(fsid, mask, nr, r); }

static void ev1(uint64_t mask, const char *name) {
	struct R r = {FAN_EVENT_INFO_TYPE_DFID_NAME, name, 8, 8, 0};
	feed(mask, 1, &r);
}

int main(int argc, char **argv) {
	if (argc < 2) return 2;
	const char *sc = argv[1];
	const char *dir = argc > 2 ? argv[2] : "/work";
	fss[0].fsid[0] = fsid[0];
	fss[0].fsid[1] = fsid[1];
	fss[0].cache_gen = ++next_fs_gen;
	nfs = 1;
	caps_rename = caps_target = 1;
	cache_init(1024);
	/* the mounts' fd is 99, not a descriptor: any lookup that is not in the cache fails */
	if (!strncmp(sc, "binds", 5) || !strcmp(sc, "remove-mount")) {
		/* the mount of the whole filesystem, and two folders of it bound elsewhere, one of them in a folder that sorts before it */
		if (!strcmp(sc, "binds") || !strcmp(sc, "binds-move") || !strcmp(sc, "remove-mount")) addm("/srv/p", "/");
		if (!strcmp(sc, "binds") || !strncmp(sc, "binds-move", 10) || !strcmp(sc, "remove-mount")) {
			addm("/h/.archives", "/repositories/.archives");
			addm("/h/.data/o", "/repositories/.data/o");
			addm("/h/.data/o2", "/repositories/.data/o2");
		}
		if (!strcmp(sc, "binds-nobase")) {
			addm("/m/a", "/repositories/.data/a"); /* a bind of a folder */
			addm("/m/ab", "/repositories/.data/a/b"); /* a bind of a folder of that bind */
		}
		if (!strcmp(sc, "binds-top")) { /* a mount at "/" that shows a folder, and one that shows the whole filesystem somewhere else */
			addm("/", "/x");
			addm("/all", "/");
		}
	} else if (!strncmp(sc, "neg-", 4)) {
		if (!strcmp(sc, "neg-gone")) { /* the whole filesystem and two binds */
			addm("/srv/p", "/");
			addm("/h/a", "/x/a");
			addm("/h/b", "/x/b");
		} else { /* three binds, none of the whole filesystem */
			addm("/m/a", "/x/a");
			addm("/m/b", "/x/b");
			addm("/m/c", "/x/c");
		}
	} else if (!strcmp(sc, "dir-rename-gone")) {
		addm("/m/a", "/x/a");
		addm("/m/b", "/x/b");
	} else addm("/", "/");
	prime(dir);
	uint64_t all = FAN_CREATE | FAN_DELETE | FAN_ATTRIB | FAN_MODIFY | FAN_CLOSE_WRITE;
	if (!strcmp(sc, "merged")) ev1(all, "f"); /* DIR/f exists or not: the caller decides */
	else if (!strcmp(sc, "modify-delete")) ev1(FAN_MODIFY | FAN_CLOSE_WRITE | FAN_DELETE, "f");
	else if (!strcmp(sc, "burst")) {
		for (int i = 0; i < 1000; i++) ev1(FAN_MODIFY, "a");
		ev1(FAN_CLOSE_WRITE, "a");
		ev1(FAN_CREATE, "b");
		thr_flush(now_ms(), 1);
		stats_emit();
	} else if (!strcmp(sc, "neg-burst")) {
		struct R r = {FAN_EVENT_INFO_TYPE_DFID_NAME, "temp", 8, 8, 0, 2};
		for (int i = 0; i < 20000; i++) {
			r.alt = i % 2 ? 2 : 5;
			feed(FAN_CLOSE_WRITE, 1, &r);
		}
		stats_emit();
		stats_emit(); /* unchanged counters must stay silent */
	} else if (!strcmp(sc, "overflow")) {
		ev1(FAN_CREATE, "a"); /* a hit */
		struct fanotify_event_metadata ov = {0};
		ov.event_len = sizeof ov;
		ov.vers = FANOTIFY_METADATA_VERSION;
		ov.metadata_len = sizeof ov;
		ov.mask = FAN_Q_OVERFLOW;
		ov.fd = FAN_NOFD;
		handle(&ov);
		ev1(FAN_CREATE, "b"); /* a miss now: the cache was dropped, and the lookup fails */
		stats_emit();
	} else if (!strcmp(sc, "dir-rename-cache")) {
		/* Rename /work/moved -> /work/dest: directory renames clear the entire FID
		 * cache of the affected filesystem so nested renames in one backlog can never resolve stale paths. */
		prime_h("/work/moved/sub", DIRH2);
		prime_h("/work/moved2", DIRH3);
		prime_h("/other", DIRH4);
		struct R mv[2] = {
			{FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, "moved", 8, 8, 0, 0},
			{FAN_EVENT_INFO_TYPE_NEW_DFID_NAME, "dest", 8, 8, 0, 0},
		};
		feed(FAN_RENAME | FAN_ONDIR, 2, mv);
		struct R r_sub = {FAN_EVENT_INFO_TYPE_DFID_NAME, "a", 8, 8, 0, 1};
		struct R r_sib = {FAN_EVENT_INFO_TYPE_DFID_NAME, "b", 8, 8, 0, 6};
		struct R r_oth = {FAN_EVENT_INFO_TYPE_DFID_NAME, "c", 8, 8, 0, 7};
		feed(FAN_CREATE, 1, &r_sub); /* must miss (cache cleared) */
		feed(FAN_CREATE, 1, &r_sib); /* must miss (cache cleared) */
		feed(FAN_CREATE, 1, &r_oth); /* must miss (cache cleared) */
		stats_emit();
	} else if (!strcmp(sc, "dir-rename-cross-fs")) {
		/* Directory rename on fs0 invalidates fs0's cache without evicting fs1's cached handles. */
		int fsid2[2] = {3, 4};
		fss[1].fsid[0] = fsid2[0];
		fss[1].fsid[1] = fsid2[1];
		fss[1].cache_gen = ++next_fs_gen;
		nfs = 2;
		addm_fs(1, "/data", "/");
		prime_h("/work/moved/sub", DIRH2);
		prime_fs(fsid2, "/keep", DIRH3);
		struct R mv[2] = {
			{FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, "moved", 8, 8, 0, 0},
			{FAN_EVENT_INFO_TYPE_NEW_DFID_NAME, "dest", 8, 8, 0, 0},
		};
		feed(FAN_RENAME | FAN_ONDIR, 2, mv);
		struct R r_same = {FAN_EVENT_INFO_TYPE_DFID_NAME, "a", 8, 8, 0, 1};
		struct R r_other = {FAN_EVENT_INFO_TYPE_DFID_NAME, "ok", 8, 8, 0, 6};
		feed(FAN_CREATE, 1, &r_same);           /* fs0: must miss */
		feed_fs(fsid2, FAN_CREATE, 1, &r_other); /* fs1: must hit */
		stats_emit();
	} else if (!strcmp(sc, "dir-rename-gone")) {
		/* Proven-unlinked handles (open fd + fstat st_nlink == 0) survive per-FS dir renames,
		 * while ESTALE (GONE) and outside-mount (NOT_HERE) negative entries are re-checked. */
		char unlinked[PATH_MAX];
		snprintf(unlinked, sizeof unlinked, "%s/unlinked", dir);
		if (mkdir(unlinked, 0700) != 0) return 3;
		dead_dir_fd = open(unlinked, O_PATH | O_CLOEXEC);
		if (dead_dir_fd < 0) return 4;
		if (rmdir(unlinked) != 0) return 5;
		prime("/x/a");
		struct R rdead = {FAN_EVENT_INFO_TYPE_DFID_NAME, "z", 8, 8, 0, 8};
		struct R rgone = {FAN_EVENT_INFO_TYPE_DFID_NAME, "a", 8, 8, 0, 2};
		struct R routs = {FAN_EVENT_INFO_TYPE_DFID_NAME, "b", 8, 8, 0, 3};
		feed(FAN_CREATE, 1, &rdead); /* miss -> 1 open (PROVEN_GONE, nlink=0), cached gone=1 */
		feed(FAN_CREATE, 1, &rgone); /* miss -> 1 open (ESTALE), cached gone=0 */
		feed(FAN_CREATE, 1, &routs); /* miss -> 2 opens (outside binds), cached gone=0 */
		struct R mv[2] = {
			{FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, "moved", 8, 8, 0, 0},
			{FAN_EVENT_INFO_TYPE_NEW_DFID_NAME, "dest", 8, 8, 0, 0},
		};
		feed(FAN_RENAME | FAN_ONDIR, 2, mv); /* clears fs0 cache_gen */
		feed(FAN_CREATE, 1, &rdead); /* must hit PROVEN_GONE (0 new opens) */
		feed(FAN_CREATE, 1, &rgone); /* must miss ESTALE (1 new open) */
		feed(FAN_CREATE, 1, &routs); /* must miss NOT_HERE (2 new opens) */
		close(dead_dir_fd);
		dead_dir_fd = -1;
		stats_emit();
		out_flush();
		printf("calls=%llu\n", fake_opens);
		return 0;
	} else if (!strcmp(sc, "dir-live-deleted-suffix")) {
		/* A live directory whose literal name ends in " (deleted)" has st_nlink > 0 and must not be marked GONE. */
		char live[PATH_MAX];
		snprintf(live, sizeof live, "%s/job (deleted)", dir);
		if (mkdir(live, 0700) != 0) return 3;
		live_del_dir = live;
		struct R rlive = {FAN_EVENT_INFO_TYPE_DFID_NAME, "ok", 8, 8, 0, 9};
		feed(FAN_CREATE, 1, &rlive);
		stats_emit();
	} else if (!strcmp(sc, "rename-held")) {
		ev1(FAN_MODIFY, "a"); /* reported */
		ev1(FAN_MODIFY, "a"); /* held back: inside the second */
		struct R r[2] = {{FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, "a", 8, 8, 0}, {FAN_EVENT_INFO_TYPE_NEW_DFID_NAME, "b", 8, 8, 0}};
		feed(FAN_RENAME, 2, r);
	} else if (!strcmp(sc, "short-handle")) {
		/* the record claims a 64 byte handle and holds 2 */
		struct R r = {FAN_EVENT_INFO_TYPE_DFID_NAME, NULL, 64, 2, 0};
		feed(FAN_CREATE, 1, &r);
		struct R r2 = {FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, NULL, 100, 3, 0};
		feed(FAN_RENAME, 1, &r2);
		ev1(FAN_CREATE, "ok"); /* a good event after the bad ones still works */
	} else if (!strcmp(sc, "name-no-nul")) {
		struct R r = {FAN_EVENT_INFO_TYPE_DFID_NAME, "unterminated", 8, 8, 1};
		feed(FAN_CREATE, 1, &r);
		ev1(FAN_CREATE, "ok");
	} else if (!strcmp(sc, "remove-mount")) {
		/* remove one bind mount and verify remaining mounts stay active and cache resets cleanly */
		char unesc[PATH_MAX];
		if (unescape_path(unesc, sizeof unesc, "/h/.data/o\\\\x\\x0a1") != 0 || strcmp(unesc, "/h/.data/o\\x\n1") != 0) return 3;
		ev1(FAN_CREATE, "before");
		mount_remove_live(-1, 0, "/h/.data/o");
		prime(dir);
		ev1(FAN_CREATE, "after");
	} else if (!strncmp(sc, "binds", 5) && strcmp(sc, "binds-move") && strcmp(sc, "binds-move-only")) {
		ev1(FAN_CREATE, "f");
		stats_emit();
	} else if (!strcmp(sc, "binds-move") || !strcmp(sc, "binds-move-only")) {
		/* DIR (argv 2) holds the old name, DIR2 (argv 3) the new one */
		prime2(argc > 3 ? argv[3] : dir);
		struct R r[2] = {{FAN_EVENT_INFO_TYPE_OLD_DFID_NAME, "f", 8, 8, 0, 0}, {FAN_EVENT_INFO_TYPE_NEW_DFID_NAME, "g", 8, 8, 0, 1}};
		feed(FAN_RENAME, 2, r);
		stats_emit();
	} else if (!strncmp(sc, "neg-", 4)) {
		/* two events in one folder whose handle is: gone (neg-gone), outside every mount (neg-outside, then an overflow and a third event), or not openable (neg-transient) */
		int alt = !strcmp(sc, "neg-gone") ? 2 : !strcmp(sc, "neg-outside") ? 3 : 4;
		struct R r = {FAN_EVENT_INFO_TYPE_DFID_NAME, "f", 8, 8, 0, alt};
		feed(FAN_CREATE, 1, &r);
		feed(FAN_CREATE, 1, &r);
		if (!strcmp(sc, "neg-outside")) {
			struct fanotify_event_metadata ov = {0};
			ov.event_len = sizeof ov;
			ov.vers = FANOTIFY_METADATA_VERSION;
			ov.metadata_len = sizeof ov;
			ov.mask = FAN_Q_OVERFLOW;
			ov.fd = FAN_NOFD;
			handle(&ov); /* the cache is dropped: the folder is asked about again */
			feed(FAN_CREATE, 1, &r);
		}
		stats_emit();
		out_flush();
		printf("calls=%llu\n", fake_opens);
		return 0;
	} else return 2;
	out_flush();
	return 0;
}
