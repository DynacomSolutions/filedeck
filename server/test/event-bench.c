/* Drive the production decoder with cached directory handles on Linux.
 * No fanotify privileges or host filesystem changes are required. */
#define main fanwatch_main
#include "../native/filedeck-fanwatch.c"
#undef main

int main(int argc, char **argv) {
	if (argc != 4) return 2;
	int seconds = atoi(argv[2]), rate = atoi(argv[3]);
	struct mnt mount = { .target = argv[1], .tlen = strlen(argv[1]), .root = "/", .rlen = 1 };
	fss[0].m = &mount;
	fss[0].nm = nfs = 1;
	cache_init(65536);
	struct fanotify_event_metadata buf[8] = {0}, *ev = buf;
	struct fanotify_event_info_fid *fid = (void *)(ev + 1);
	struct file_handle *fh = (void *)fid->handle;
	fh->handle_bytes = 8;
	fh->handle_type = 1;
	fid->hdr.info_type = FAN_EVENT_INFO_TYPE_DFID_NAME;
	char *name = (char *)fh->f_handle + 8;
	ev->metadata_len = sizeof *ev;
	ev->vers = FANOTIFY_METADATA_VERSION;
	ev->fd = FAN_NOFD;
	for (uint64_t i = 0; i < 146; i++) {
		char path[128];
		if (i < 64) snprintf(path, sizeof path, "/build/group%u/outputs/objects/cache/%u", (unsigned)i % 4, (unsigned)i);
		else snprintf(path, sizeof path, "/jobs/%u", (unsigned)i);
		unsigned char key[KEYMAX];
		memcpy(fh->f_handle, &i, 8);
		size_t len = key_make(key, fss[0].fsid, fh);
		cache_put(key, len, path);
	}
	out("#ready 1\n", 9);
	out_flush();
	char command[32];
	if (!fgets(command, sizeof command, stdin)) return 1;
	long long start = now_ms();
	/* Up to 95 events every 5 ms. A coprime stride interleaves the five
	 * measured frequencies. Vary names so native throttling cannot
	 * reduce the requested rate. Touch 25 cold and two wide paths/s. */
	for (int batch = 0; batch < seconds * 200; batch++) {
		for (int n = batch * (long long)rate / 200; n < (batch + 1) * (long long)rate / 200; n++) {
			int k = n * 7919LL % 19000;
			ev->mask = k < 5710 ? FAN_CLOSE_WRITE : k < 11314 ? FAN_DELETE :
				k < 14540 ? FAN_CREATE : k < 17587 ? FAN_MODIFY : FAN_ATTRIB;
			uint64_t i = rate == 100 ? 0 : n % 64;
			if (n % (rate / 25) == 0) i = 64 + (n / (rate / 25)) % 80;
			else if (n % (rate / 2) == 1) i = 144 + (n / (rate / 2)) % 2;
			memcpy(fh->f_handle, &i, 8);
			int len = sprintf(name, "intermediate-output-%08d.o", n);
			ev->event_len = (unsigned)(name + len + 1 - (char *)ev);
			fid->hdr.len = ev->event_len - sizeof *ev;
			handle(ev);
		}
		thr_flush(now_ms(), 0);
		out_flush();
		long long left = start + (batch + 1) * 5 - now_ms();
		if (left > 0) usleep((useconds_t)left * 1000);
	}
	stats_emit();
	out("#sync\n", 6);
	out_flush();
	/* Keep /proc counters available until the measurement ends. */
	return getchar() == EOF ? 0 : 1;
}
