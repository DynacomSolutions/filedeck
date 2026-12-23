// SPDX-License-Identifier: GPL-2.0
/*
 * filedeck-holders, kernel side: sends an event for every way a process comes to hold a file or a folder, to one ring buffer. The loader
 * (filedeck-holders.c) passes the records to the agent, which keeps the table "who holds what" (server/src/holders-table.ts).
 *
 * What a process holds, and the hook that sees it begin:
 *   open file descriptor   fentry fd_install(fd, file)       every way a descriptor is made: open, dup, F_DUPFD, SCM_RIGHTS, pidfd_getfd, ...
 *                          fentry __x64_sys_dup2/dup3        dup2 and dup3 set a descriptor without fd_install; the hook reads the file of oldfd at the entry
 *                                 (arm64: __arm64_sys_dup3, which 32-bit processes use too; and __ia32_sys_dup2/dup3 on x86, only where the kernel has them)
 *                          fentry replace_fd                 a descriptor set by seccomp (SECCOMP_IOCTL_NOTIF_ADDFD with SETFD)
 *   descriptor closed      fentry filp_flush(file, owner)    close, close_range, exec of a close-on-exec file, exit, and the file that dup2 replaced
 *   working/root folder    fentry set_fs_pwd, set_fs_root    chdir, fchdir, chroot (pivot_root also sets fs_struct for other tasks: chroot_fs_refs marks the pid)
 *   executable             fentry begin_new_exec, then tp_btf sched_process_exec
 *   file mapping           fentry security_mmap_file(file)   every mmap of a file, also those of an exec
 *   fork                   tp_btf sched_process_fork         the child holds what the parent holds (a fork of a multi-threaded parent, of the agent, or one
 *                                                            that shares the file table or folders is marked: the table reads the child again)
 *   io_uring               fd_install, tp_btf io_uring_register, iterators
 *                                                            a ring holds files without a descriptor only when files are registered with it. A record URING
 *                                                            with aux = 1 says that the process holds a ring with registered files (the table says unproven).
 *                                                            A ring without registered files holds nothing and is ignored.
 *   descriptors in a message fentry __scm_send               a record SCM: the sender's holds stay until the sender ends (the files may be in flight)
 *   unshare(CLONE_FILES, CLONE_FS, CLONE_NEWNS), close_range(CLOSE_RANGE_UNSHARE)
 *                          fexit  __x64_sys_unshare, __x64_sys_close_range   a thread of a multi-threaded process gets a copy of its tables: the process is read again
 *   dup2, dup3 exit        fexit  __x64_sys_dup2/dup3        the table is compared with the file that the entry saw; a difference, or other threads, reads the process again
 *   exit                   tp_btf sched_process_exit         the table forgets the process (only when its last thread ends)
 *   inode moved            fentry security_inode_rename      only a move to another folder (a rename in one folder changes no chain)
 *   rename under way       fentry and fexit vfs_rename       a chain that was read while a rename ran is marked cut, and its pid dirty
 * And three BPF iterators (task_file, task_vma, task) that read the same facts from the kernel for one process: the start-up pass and the re-read of a
 * process whose events may be lost. They run in the kernel, need no /proc and no ptrace permission.
 *
 * The identity of what is held is the superblock device and the inode number, plus the inode numbers of the folders above it. A tree is held when its
 * root inode is the held inode or one of those folders. This does not depend on the name, on the mount namespace or on bind mounts.
 * Only regular files and folders on a real filesystem count. Sockets, pipes, devices and the pseudo filesystems (proc, sysfs, cgroup, overlay, ...) do not.
 *
 * Nothing is sent for the agent and the loader themselves (the ignore pids in `cfg`), but the fork of a child of the agent is. When a record cannot be
 * sent (ring full) the pid is put in `dirty` and `stats` counts it: the loader reports it and the agent reads the pid again. A lost FORK or MOVED record
 * puts pid 0 in `dirty`: the loader reports "events of unknown pids were lost" and the agent reads every process again.
 */
#include "holders-vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>
#include <bpf/bpf_tracing.h>
#include "filedeck-holders.h"

#define S_IFMT 0170000
#define S_IFDIR 0040000
#define S_IFREG 0100000
#define PF_KTHREAD 0x00200000u
#define DIRTY_ENTRIES 65536
#define MT_ENTRIES 262144

struct {
	__uint(type, BPF_MAP_TYPE_RINGBUF);
	__uint(max_entries, 16 * 1024 * 1024);
} rb SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_PERCPU_ARRAY);
	__uint(max_entries, HS_COUNT);
	__type(key, u32);
	__type(value, u64);
} stats SEC(".maps");

struct {
	__uint(type, BPF_MAP_TYPE_ARRAY);
	__uint(max_entries, HC_COUNT);
	__type(key, u32);
	__type(value, u32);
} cfg SEC(".maps");

/* pids whose records were lost: the loader reads and clears it. Key 0: records of unknown pids were lost. */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, DIRTY_ENTRIES);
	__type(key, u32);
	__type(value, u8);
} dirty SEC(".maps");

/*
 * The calls that are under way now and that change a process's tables (unshare, close_range with UNSHARE, dup2, dup3), per process: +1 at the entry, -1 at
 * the exit. A `sync` reports a process with a count above zero as dirty: its table may change after the answer, and the exit (which sends the DIRTY
 * record) has not run yet. The entry of a call that began before the hooks were attached has no count: its exit finds zero and changes nothing.
 */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 65536);
	__type(key, u32);
	__type(value, u32);
} busy SEC(".maps");

struct dup_save {
	u64 file;
	u32 reads;
};

/* the file of `oldfd` that a dup2 or dup3 saw at its entry, per thread (pid_tgid), for the check at its exit */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 65536);
	__type(key, u64);
	__type(value, struct dup_save);
} dup_saved SEC(".maps");

/* the number of times the snapshot iterators have read each process: a read that runs inside a dup2 or dup3 call has not seen the descriptor that the call is making */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, 65536);
	__type(key, u32);
	__type(value, u32);
} reads SEC(".maps");

/* the processes that have had more than one thread since the helper started (or since the pass that read them) */
struct {
	__uint(type, BPF_MAP_TYPE_HASH);
	__uint(max_entries, MT_ENTRIES);
	__type(key, u32);
	__type(value, u8);
} mt_seen SEC(".maps");

/* Renames that run now (busy) and that have ended (gen): a chain that was read while one ran or ended is not trusted. A rename that began before the
 * hooks were attached may end after: its end finds busy at zero and changes nothing (the decrement is a compare and swap, never below zero). */
volatile int rename_busy;
volatile u32 rename_gen;

static __always_inline void count(u32 which)
{
	u64 *v = bpf_map_lookup_elem(&stats, &which);
	if (v)
		*v += 1;
}

static __always_inline bool ignored(u32 pid)
{
	u32 a = HC_IGNORE_A, b = HC_IGNORE_B;
	u32 *x = bpf_map_lookup_elem(&cfg, &a);
	u32 *y = bpf_map_lookup_elem(&cfg, &b);
	return (x && *x == pid) || (y && *y == pid);
}

/* Filesystems that hold no file of a tree that someone could clean: a hold on them is not tracked. */
static __always_inline bool untracked_magic(unsigned long m)
{
	switch (m) {
	case 0x9fa0: /* proc */
	case 0x62656572: /* sysfs */
	case 0x27e0eb: /* cgroup */
	case 0x63677270: /* cgroup2 */
	case 0x1cd1: /* devpts */
	case 0x794c7630: /* overlayfs */
	case 0x09041934: /* anon_inodefs */
	case 0x534f434b: /* sockfs */
	case 0x50495045: /* pipefs */
	case 0x64626720: /* debugfs */
	case 0x74726163: /* tracefs */
	case 0xcafe4a11: /* bpf */
	case 0x6e736673: /* nsfs */
	case 0x19800202: /* mqueue */
	case 0x42494e4d: /* binfmt_misc */
	case 0x73636673: /* securityfs */
	case 0x62656570: /* configfs */
	case 0x6165676c: /* pstore */
	case 0xde5e81e4: /* efivarfs */
		return true;
	}
	return false;
}

/*
 * Fills `r` from a dentry: the superblock device, the inode number and (when `with_chain`) the inode numbers of the folders above, up to the root of
 * the superblock. Returns false for what is not tracked (not a regular file or a folder, or a pseudo filesystem).
 */
static __always_inline bool fill(struct holders_rec *r, struct dentry *d, bool with_chain)
{
	r->flags = 0;
	r->nchain = 0;
	r->key = 0;
	if (!d)
		return false;
	struct inode *inode = BPF_CORE_READ(d, d_inode);
	if (!inode)
		return false;
	u32 fmt = BPF_CORE_READ(inode, i_mode) & S_IFMT;
	if (fmt != S_IFREG && fmt != S_IFDIR)
		return false;
	struct super_block *sb = BPF_CORE_READ(inode, i_sb);
	if (!sb || untracked_magic(BPF_CORE_READ(sb, s_magic)))
		return false;
	r->dev = BPF_CORE_READ(sb, s_dev);
	r->ino = BPF_CORE_READ(inode, i_ino);
	if (!with_chain)
		return true;

	/* A rename that runs during the walk can give a chain that never existed (the parents are read one by one). The kernel's own check is the sequence
	 * of rename_lock; the hooks on vfs_rename give the same: nothing ran at the start, nothing ran at the end, and none ended in between. */
	int busy0 = rename_busy;
	u32 gen0 = rename_gen;
	struct dentry *cur = d;
	u32 n = 0;
#pragma unroll
	for (int i = 0; i < HOLDERS_MAX_CHAIN; i++) {
		struct dentry *p = BPF_CORE_READ(cur, d_parent);
		if (!p || p == cur)
			break;
		struct inode *pi = BPF_CORE_READ(p, d_inode);
		if (!pi)
			break;
		r->chain[i] = BPF_CORE_READ(pi, i_ino);
		n = i + 1;
		cur = p;
	}
	r->nchain = n;
	/* complete only when the walk ended at the root of the superblock */
	if (cur != BPF_CORE_READ(sb, s_root) || BPF_CORE_READ(cur, d_parent) != cur)
		r->flags |= HF_TRUNCATED;
	if (busy0 > 0 || rename_busy > 0 || gen0 != rename_gen)
		r->flags |= HF_TRUNCATED | HF_CUT;
	return true;
}

static __always_inline void mark_dirty(u32 pid)
{
	u8 one = 1;
	if (bpf_map_update_elem(&dirty, &pid, &one, BPF_ANY))
		count(HS_DIRTY_LOST);
}

static __always_inline void busy_inc(u32 pid)
{
	u32 one = 1;
	u32 *v = bpf_map_lookup_elem(&busy, &pid);
	if (!v && bpf_map_update_elem(&busy, &pid, &one, BPF_NOEXIST) == 0)
		return;
	v = bpf_map_lookup_elem(&busy, &pid);
	if (v)
		__sync_fetch_and_add(v, 1);
	else
		mark_dirty(pid); /* the map is full: the sync cannot see this call */
}

static __always_inline void busy_dec(u32 pid)
{
	u32 *v = bpf_map_lookup_elem(&busy, &pid);
	if (!v)
		return;
	/* an atomic subtraction that cannot fail; an exit without a counted entry (the call began before the hooks were attached) would go below zero: put it back */
	u32 old = __sync_fetch_and_add(v, (u32)-1);
	if (old == 0)
		__sync_fetch_and_add(v, 1);
}

static __always_inline u32 reads_now(u32 pid)
{
	u32 *r = bpf_map_lookup_elem(&reads, &pid);
	return r ? *r : 0;
}

static __always_inline void reads_inc(u32 pid)
{
	u32 one = 1;
	u32 *r = bpf_map_lookup_elem(&reads, &pid);
	if (r)
		__sync_fetch_and_add(r, 1);
	else if (bpf_map_update_elem(&reads, &pid, &one, BPF_NOEXIST)) {
		r = bpf_map_lookup_elem(&reads, &pid);
		if (r)
			__sync_fetch_and_add(r, 1);
	}
}

/*
 * A record is reserved in the ring first, then filled, then submitted (or discarded). The consumer reads the ring in the order of the reservations and
 * stops at one that is not submitted yet, so the order of the records is the order in which the hooks began, not the order in which they ended.
 * This matters for a fork: the child's copy of the parent's holds is made at the fork, and an open that began before it must be in the ring before it.
 * A record with a chain takes the whole structure, one without takes the header only (`len` says how much is valid).
 */
static __always_inline struct holders_rec *rbegin_full(void)
{
	return bpf_ringbuf_reserve(&rb, sizeof(struct holders_rec), 0);
}

static __always_inline struct holders_rec *rbegin_hdr(void)
{
	return bpf_ringbuf_reserve(&rb, HOLDERS_HDR_BYTES, 0);
}

/* the record could not be made (the ring is full): the table must read again what it may miss */
static __always_inline void lost(u16 type, u32 pid, u32 aux)
{
	count(HS_DROPS);
	mark_dirty(pid);
	if (type == HT_FORK) {
		/* the child's copy of the parent's holds is missing, and so are the holds of the child's own events: every process is read again */
		mark_dirty(aux);
		mark_dirty(0);
	} else if (type == HT_MOVED) {
		mark_dirty(0);
	} else if (type == HT_SCM || type == HT_URING) {
		/* what was sent in a message, or a ring that has no descriptor, cannot be read again from the kernel: the loss stays (a reason of its own) */
		mark_dirty(0);
		count(HS_STICKY_LOST);
	}
}

static __always_inline void rsend(struct holders_rec *r, u16 type, u32 pid, u32 aux, u32 extra_flags)
{
	u32 n = r->nchain;
	if (n > HOLDERS_MAX_CHAIN)
		n = HOLDERS_MAX_CHAIN;
	u32 len = HOLDERS_HDR_BYTES + n * 8;
	r->nchain = n;
	r->len = len;
	r->type = type;
	r->pid = pid;
	r->aux = aux;
	r->flags |= extra_flags;
	u32 flags = r->flags;
	bpf_ringbuf_submit(r, 0);
	count(HS_EVENTS);
	if (flags & HF_CUT) {
		/* the chain of this record was read while a rename ran: the file may be in another folder than it says;
		 * snapshot records (type >= HT_SFD) carry HF_CUT to the table, which schedules a bounded re-read */
		if (type < HT_SFD)
			mark_dirty(pid);
		count(HS_CUT);
	}
}

static __always_inline u32 cur_tgid(void)
{
	return (u32)(bpf_get_current_pid_tgid() >> 32);
}

/* a record for the current task about a file */
static __always_inline int file_event(u16 type, u32 aux, struct file *file, bool with_chain)
{
	u32 pid = cur_tgid();
	if (!file || ignored(pid))
		return 0;
	struct holders_rec *r = with_chain ? rbegin_full() : rbegin_hdr();
	if (!r) {
		lost(type, pid, aux);
		return 0;
	}
	if (!fill(r, BPF_CORE_READ(file, f_path.dentry), with_chain)) {
		bpf_ringbuf_discard(r, 0);
		return 0;
	}
	bpf_get_current_comm(r->comm, sizeof(r->comm));
	rsend(r, type, pid, aux, 0);
	return 0;
}

/* a record for the current task about a path, set in the fs_struct `fs` (two threads of a process may have two) */
static __always_inline int path_event(u16 type, struct path *path, struct fs_struct *fs)
{
	u32 pid = cur_tgid();
	if (!path || ignored(pid))
		return 0;
	struct holders_rec *r = rbegin_full();
	if (!r) {
		lost(type, pid, 0);
		return 0;
	}
	if (!fill(r, BPF_CORE_READ(path, dentry), true)) {
		bpf_ringbuf_discard(r, 0);
		return 0;
	}
	r->key = (u64)fs;
	bpf_get_current_comm(r->comm, sizeof(r->comm));
	rsend(r, type, pid, 0, 0);
	return 0;
}

/* Does the ring of this io_uring file have registered (fixed) files? They are held by the ring, and no descriptor shows them. When the kernel has neither
 * field that tells it, the answer is yes (never a false "no"). */
static __always_inline bool uring_has_files(struct file *file)
{
	struct io_ring_ctx *ctx = BPF_CORE_READ(file, private_data);
	if (!ctx)
		return true;
	if (bpf_core_field_exists(ctx->file_table.data.nr))
		return BPF_CORE_READ(ctx, file_table.data.nr) != 0;
	if (bpf_core_field_exists(ctx->nr_user_files))
		return BPF_CORE_READ(ctx, nr_user_files) != 0;
	return true;
}

/* The anonymous inode of an io_uring is named "[io_uring]". */
static __always_inline bool is_uring(struct file *file)
{
	struct dentry *d = BPF_CORE_READ(file, f_path.dentry);
	if (!d || BPF_CORE_READ(d, d_name.len) != 10)
		return false;
	const unsigned char *name = BPF_CORE_READ(d, d_name.name);
	char b[12] = {};
	if (bpf_probe_read_kernel_str(b, sizeof(b), name) < 0)
		return false;
	return b[0] == '[' && b[1] == 'i' && b[2] == 'o' && b[3] == '_' && b[4] == 'u' && b[5] == 'r' && b[6] == 'i' && b[7] == 'n' && b[8] == 'g' && b[9] == ']' && b[10] == 0;
}

/* a record without a file: the pid and the name of the current task */
static __always_inline int pid_event(u16 type, u32 pid, u32 aux, u32 flags)
{
	struct holders_rec *r = rbegin_hdr();
	if (!r) {
		lost(type, pid, aux);
		return 0;
	}
	r->flags = 0;
	r->nchain = 0;
	r->dev = 0;
	r->ino = 0;
	r->key = 0;
	bpf_get_current_comm(r->comm, sizeof(r->comm));
	rsend(r, type, pid, aux, flags);
	return 0;
}

/* ---- descriptors ---- */

SEC("fentry/fd_install")
int BPF_PROG(h_fd_install, unsigned int fd, struct file *file)
{
	u32 pid = cur_tgid();
	if (file && !ignored(pid) && is_uring(file))
		return pid_event(HT_URING, pid, uring_has_files(file) ? 1 : 0, 0);
	return file_event(HT_FD, fd, file, true);
}

/* Files are registered with a ring (IORING_REGISTER_FILES 2, FILES_UPDATE 6, FILES2 13, FILES_UPDATE2 14): the ring holds them from now on. */
SEC("tp_btf/io_uring_register")
int BPF_PROG(h_uring_register, void *rctx, unsigned int opcode, unsigned int nr_files, unsigned int nr_bufs, long ret)
{
	u32 pid = cur_tgid();
	if (ignored(pid) || (opcode != 2 && opcode != 6 && opcode != 13 && opcode != 14))
		return 0;
	return pid_event(HT_URING, pid, 1, 0);
}

/* seccomp's SECCOMP_IOCTL_NOTIF_ADDFD with SETFD puts a file into a descriptor of the task without fd_install (and closes the old one with filp_close) */
SEC("fentry/replace_fd")
int BPF_PROG(h_replace_fd, unsigned int fd, struct file *file, unsigned int flags)
{
	return file_event(HT_FD, fd, file, true);
}

/*
 * Descriptors sent in a message (SCM_RIGHTS): the files are in flight, held by no process, until the other side reads them or the socket ends. The hook is
 * at the entry, before `__scm_send` takes its references: a close by another thread after that point cannot come before this record in the ring, so the
 * table has the sender's holds when it pins them. The message is read in userspace (the control data is not copied yet), so every message that has control
 * data counts, not only those with descriptors (SCM_CREDENTIALS is the same call): the pin is the safe side.
 */
SEC("fentry/__scm_send")
int BPF_PROG(h_scm_send, struct socket *sock, struct msghdr *msg, struct scm_cookie *scm)
{
	u32 pid = cur_tgid();
	if (!msg || !BPF_CORE_READ(msg, msg_controllen) || ignored(pid))
		return 0;
	return pid_event(HT_SCM, pid, 0, 0);
}

/* filp_flush, not filp_close: recent kernels (7.2 for sure) make the close system call call filp_flush and fput_close_sync itself, and filp_close (which calls filp_flush) is for the other paths */
SEC("fentry/filp_flush")
int BPF_PROG(h_filp_flush, struct file *file, void *owner)
{
	/* The owner is the file table that the descriptor is closed in. A task that drops the last reference of another process's table (a reader of
	 * /proc/<pid>/fd) closes files of that table: those are not its own. At exit the task has no table any more (files is NULL), and the table is its own. */
	struct task_struct *t = (struct task_struct *)bpf_get_current_task();
	void *files = BPF_CORE_READ(t, files);
	if (files && files != owner)
		return 0;
	return file_event(HT_CLOSE, 0, file, false);
}

/*
 * dup2 and dup3 make a second descriptor for the file of `oldfd`, with no fd_install. The hook is at the entry and reads the file of oldfd: the process
 * holds that file when the call begins, and the call makes a descriptor of it (a call that fails leaves one extra hold until the next close or read:
 * the safe side). At the exit the table of descriptors would have to be read again, and another thread may have changed newfd by then.
 */
static __always_inline int dup_enter(struct pt_regs *regs, bool dup2, bool compat)
{
#if defined(__TARGET_ARCH_x86)
	unsigned int oldfd = compat ? (unsigned int)BPF_CORE_READ(regs, bx) : (unsigned int)BPF_CORE_READ(regs, di);
	unsigned int newfd = compat ? (unsigned int)BPF_CORE_READ(regs, cx) : (unsigned int)BPF_CORE_READ(regs, si);
#else
	unsigned int oldfd = (unsigned int)BPF_CORE_READ(regs, regs[0]);
	unsigned int newfd = (unsigned int)BPF_CORE_READ(regs, regs[1]);
#endif
	if (dup2 && oldfd == newfd)
		return 0; /* dup2 of a descriptor onto itself changes nothing */
	struct task_struct *t = (struct task_struct *)bpf_get_current_task();
	struct files_struct *files = BPF_CORE_READ(t, files);
	if (!files)
		return 0;
	struct fdtable *fdt = BPF_CORE_READ(files, fdt);
	if (!fdt || oldfd >= BPF_CORE_READ(fdt, max_fds))
		return 0;
	struct file **fda = BPF_CORE_READ(fdt, fd);
	struct file *f = NULL;
	if (bpf_probe_read_kernel(&f, sizeof(f), fda + oldfd))
		return 0;
	u64 id = bpf_get_current_pid_tgid();
	struct dup_save saved;
	saved.file = (u64)f;
	saved.reads = reads_now(cur_tgid());
	if (!ignored(cur_tgid())) {
		if (bpf_map_update_elem(&dup_saved, &id, &saved, BPF_ANY))
			mark_dirty(cur_tgid()); /* the map is full: the exit cannot compare */
		else
			busy_inc(cur_tgid());
	}
	return file_event(HT_FD, newfd, f, true);
}

static __always_inline bool multithreaded(u32 pid)
{
	struct task_struct *t = (struct task_struct *)bpf_get_current_task();
	struct signal_struct *sig = BPF_CORE_READ(t, signal);
	return bpf_map_lookup_elem(&mt_seen, &pid) || (sig && BPF_CORE_READ(sig, live.counter) > 1);
}

/*
 * The exit of dup2 and dup3: `newfd` must now hold the file that `oldfd` held at the entry. When it does not (another thread changed `oldfd` or `newfd` in
 * between), or when the process has other threads (they can change the table between the two reads), the process is read again.
 */
static __always_inline int dup_exit(struct pt_regs *regs, long ret, bool dup2, bool compat)
{
	u32 pid = cur_tgid();
	if (ignored(pid))
		return 0;
#if defined(__TARGET_ARCH_x86)
	unsigned int oldfd = compat ? (unsigned int)BPF_CORE_READ(regs, bx) : (unsigned int)BPF_CORE_READ(regs, di);
	unsigned int newfd = compat ? (unsigned int)BPF_CORE_READ(regs, cx) : (unsigned int)BPF_CORE_READ(regs, si);
#else
	unsigned int oldfd = (unsigned int)BPF_CORE_READ(regs, regs[0]);
	unsigned int newfd = (unsigned int)BPF_CORE_READ(regs, regs[1]);
#endif
	if (dup2 && oldfd == newfd)
		return 0; /* dup2 onto itself: the entry saved nothing and counted nothing */
	u64 id = bpf_get_current_pid_tgid();
	struct dup_save *p = bpf_map_lookup_elem(&dup_saved, &id);
	if (!p)
		return pid_event(HT_DIRTY, pid, 0, 0); /* the entry was missed (the hook was attached in the middle of the call, or the map was full) */
	struct dup_save saved = *p;
	bpf_map_delete_elem(&dup_saved, &id);
	struct task_struct *t = (struct task_struct *)bpf_get_current_task();
	struct files_struct *files = BPF_CORE_READ(t, files);
	struct file *f = NULL;
	if (files) {
		struct fdtable *fdt = BPF_CORE_READ(files, fdt);
		if (fdt && newfd < BPF_CORE_READ(fdt, max_fds)) {
			struct file **fda = BPF_CORE_READ(fdt, fd);
			if (bpf_probe_read_kernel(&f, sizeof(f), fda + newfd))
				f = NULL;
		}
	}
	/* The process is read again when: newfd is not the file that oldfd had, a snapshot of this process ran during the call (it read the table before newfd
	 * was installed, and replaced the entry's record with that), or the process has other threads. A call that failed needs the read only for the snapshot. */
	int r = 0;
	if (reads_now(pid) != saved.reads || (ret >= 0 && ((u64)f != saved.file || multithreaded(pid))))
		r = pid_event(HT_DIRTY, pid, 0, 0);
	busy_dec(pid); /* after the record: a sync that finds the count at zero has the record in the ring */
	return r;
}

#if defined(__TARGET_ARCH_x86)
SEC("fentry/__x64_sys_dup3")
int BPF_PROG(h_dup3, struct pt_regs *regs)
{
	return dup_enter(regs, false, false);
}
SEC("fentry/__x64_sys_dup2")
int BPF_PROG(h_dup2, struct pt_regs *regs)
{
	return dup_enter(regs, true, false);
}
SEC("fexit/__x64_sys_dup3")
int BPF_PROG(h_dup3_x, struct pt_regs *regs, long ret)
{
	return dup_exit(regs, ret, false, false);
}
SEC("fexit/__x64_sys_dup2")
int BPF_PROG(h_dup2_x, struct pt_regs *regs, long ret)
{
	return dup_exit(regs, ret, true, false);
}
/* the calls of a 32-bit process: the loader does not load these where the kernel has no 32-bit emulation */
SEC("fentry/__ia32_sys_dup3")
int BPF_PROG(h_ia32_dup3, struct pt_regs *regs)
{
	return dup_enter(regs, false, true);
}
SEC("fentry/__ia32_sys_dup2")
int BPF_PROG(h_ia32_dup2, struct pt_regs *regs)
{
	return dup_enter(regs, true, true);
}
SEC("fexit/__ia32_sys_dup3")
int BPF_PROG(h_ia32_dup3_x, struct pt_regs *regs, long ret)
{
	return dup_exit(regs, ret, false, true);
}
SEC("fexit/__ia32_sys_dup2")
int BPF_PROG(h_ia32_dup2_x, struct pt_regs *regs, long ret)
{
	return dup_exit(regs, ret, true, true);
}
#elif defined(__TARGET_ARCH_arm64)
/* arm64 has no dup2 call (the C library makes it with dup3); a 32-bit process on arm64 uses the same wrapper */
SEC("fentry/__arm64_sys_dup3")
int BPF_PROG(h_dup3, struct pt_regs *regs)
{
	return dup_enter(regs, false, false);
}
SEC("fexit/__arm64_sys_dup3")
int BPF_PROG(h_dup3_x, struct pt_regs *regs, long ret)
{
	return dup_exit(regs, ret, false, false);
}
#endif

/* ---- folders ---- */

SEC("fentry/set_fs_pwd")
int BPF_PROG(h_set_fs_pwd, struct fs_struct *fs, struct path *path)
{
	return path_event(HT_CWD, path, fs);
}

SEC("fentry/set_fs_root")
int BPF_PROG(h_set_fs_root, struct fs_struct *fs, struct path *path)
{
	return path_event(HT_ROOT, path, fs);
}

/* pivot_root changes the root and the working folder of every task that has the old root, in place: nothing says whose, so every process is read again */
SEC("fentry/chroot_fs_refs")
int BPF_PROG(h_chroot_fs_refs, struct path *old_root, struct path *new_root)
{
	return pid_event(HT_DIRTY, 0, 0, 0);
}

/*
 * unshare gives the caller a copy of its file table (CLONE_FILES), of its folder table (CLONE_FS, and CLONE_NEWNS which implies it), and close_range with
 * CLOSE_RANGE_UNSHARE gives the file table copy before it closes. In a process with other threads the copy holds descriptors or folders that no event made,
 * and the thread's later events are counted against the process: the process is read again. The hook is at the exit: the copy exists only after the call,
 * and a read that follows the record sees it. (Without other threads the one table is replaced by its own copy: the table follows, as with a fork.)
 */
static __always_inline int unshare_enter(u64 flags, u64 mask)
{
	u32 pid = cur_tgid();
	if (!(flags & mask) || ignored(pid))
		return 0;
	busy_inc(pid);
	return 0;
}

static __always_inline int unshare_exit(u64 flags, u64 mask, long ret)
{
	u32 pid = cur_tgid();
	if (!(flags & mask) || ignored(pid))
		return 0;
	int r = 0;
	if (ret == 0 && multithreaded(pid))
		r = pid_event(HT_DIRTY, pid, 0, 0);
	busy_dec(pid); /* after the record: a sync that finds the count at zero has the record in the ring */
	return r;
}

#if defined(__TARGET_ARCH_x86)
#define ARG0(regs) ((u64)BPF_CORE_READ(regs, di))
#define ARG2(regs) ((u64)BPF_CORE_READ(regs, dx))
#define ARG0_COMPAT(regs) ((u64)(u32)BPF_CORE_READ(regs, bx))
#define ARG2_COMPAT(regs) ((u64)(u32)BPF_CORE_READ(regs, dx))
#else
#define ARG0(regs) ((u64)BPF_CORE_READ(regs, regs[0]))
#define ARG2(regs) ((u64)BPF_CORE_READ(regs, regs[2]))
#endif
#define UNSHARE_MASK (0x400 /* CLONE_FILES */ | 0x200 /* CLONE_FS */ | 0x20000 /* CLONE_NEWNS */)
#define CLOSE_RANGE_UNSHARE 2

#if defined(__TARGET_ARCH_x86)
SEC("fentry/__x64_sys_unshare")
int BPF_PROG(h_unshare_e, struct pt_regs *regs)
{
	return unshare_enter(ARG0(regs), UNSHARE_MASK);
}
SEC("fentry/__ia32_sys_unshare")
int BPF_PROG(h_ia32_unshare_e, struct pt_regs *regs)
{
	return unshare_enter(ARG0_COMPAT(regs), UNSHARE_MASK);
}
SEC("fentry/__x64_sys_close_range")
int BPF_PROG(h_close_range_e, struct pt_regs *regs)
{
	return unshare_enter(ARG2(regs), CLOSE_RANGE_UNSHARE);
}
SEC("fentry/__ia32_sys_close_range")
int BPF_PROG(h_ia32_close_range_e, struct pt_regs *regs)
{
	return unshare_enter(ARG2_COMPAT(regs), CLOSE_RANGE_UNSHARE);
}
SEC("fexit/__x64_sys_unshare")
int BPF_PROG(h_unshare, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG0(regs), UNSHARE_MASK, ret);
}
SEC("fexit/__ia32_sys_unshare")
int BPF_PROG(h_ia32_unshare, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG0_COMPAT(regs), UNSHARE_MASK, ret);
}
SEC("fexit/__x64_sys_close_range")
int BPF_PROG(h_close_range, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG2(regs), CLOSE_RANGE_UNSHARE, ret);
}
SEC("fexit/__ia32_sys_close_range")
int BPF_PROG(h_ia32_close_range, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG2_COMPAT(regs), CLOSE_RANGE_UNSHARE, ret);
}
#elif defined(__TARGET_ARCH_arm64)
SEC("fentry/__arm64_sys_unshare")
int BPF_PROG(h_unshare_e, struct pt_regs *regs)
{
	return unshare_enter(ARG0(regs), UNSHARE_MASK);
}
SEC("fentry/__arm64_sys_close_range")
int BPF_PROG(h_close_range_e, struct pt_regs *regs)
{
	return unshare_enter(ARG2(regs), CLOSE_RANGE_UNSHARE);
}
SEC("fexit/__arm64_sys_unshare")
int BPF_PROG(h_unshare, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG0(regs), UNSHARE_MASK, ret);
}
SEC("fexit/__arm64_sys_close_range")
int BPF_PROG(h_close_range, struct pt_regs *regs, long ret)
{
	return unshare_exit(ARG2(regs), CLOSE_RANGE_UNSHARE, ret);
}
#endif

/*
 * Calls that make the kernel hold a file with no descriptor of any process: BSD process accounting (`acct`) and quotas (`quotactl` QUOTAON, whose quota
 * file stays open in the kernel). Nothing in a read of the processes shows them, and nothing says when they end: the agent keeps a reason until it restarts.
 */
static __always_inline int sticky_call(u64 arg0, u32 what)
{
	u32 pid = cur_tgid();
	if (ignored(pid))
		return 0;
	if (what == 1 && !arg0)
		return 0; /* acct(NULL) turns accounting off */
	if (what == 2 && ((u32)arg0 >> 8) != 0x800002 /* Q_QUOTAON */)
		return 0;
	return pid_event(HT_STICKY, pid, what, 0);
}

#if defined(__TARGET_ARCH_x86)
SEC("fentry/__x64_sys_acct")
int BPF_PROG(h_acct, struct pt_regs *regs)
{
	return sticky_call(ARG0(regs), 1);
}
SEC("fentry/__ia32_sys_acct")
int BPF_PROG(h_ia32_acct, struct pt_regs *regs)
{
	return sticky_call(ARG0_COMPAT(regs), 1);
}
SEC("fentry/__x64_sys_quotactl")
int BPF_PROG(h_quotactl, struct pt_regs *regs)
{
	return sticky_call(ARG0(regs), 2);
}
SEC("fentry/__ia32_sys_quotactl")
int BPF_PROG(h_ia32_quotactl, struct pt_regs *regs)
{
	return sticky_call(ARG0_COMPAT(regs), 2);
}
#elif defined(__TARGET_ARCH_arm64)
SEC("fentry/__arm64_sys_acct")
int BPF_PROG(h_acct, struct pt_regs *regs)
{
	return sticky_call(ARG0(regs), 1);
}
SEC("fentry/__arm64_sys_quotactl")
int BPF_PROG(h_quotactl, struct pt_regs *regs)
{
	return sticky_call(ARG0(regs), 2);
}
#endif

/* ---- exec, mappings, fork, exit ---- */

SEC("fentry/begin_new_exec")
int BPF_PROG(h_begin_new_exec, struct linux_binprm *bprm)
{
	u32 pid = cur_tgid();
	if (ignored(pid))
		return 0;
	return pid_event(HT_EXECBEG, pid, 0, 0);
}

SEC("tp_btf/sched_process_exec")
int BPF_PROG(h_exec, struct task_struct *p, pid_t old_pid, struct linux_binprm *bprm)
{
	return file_event(HT_EXE, 0, BPF_CORE_READ(bprm, file), true);
}

SEC("fentry/security_mmap_file")
int BPF_PROG(h_mmap, struct file *file, unsigned long prot, unsigned long flags)
{
	return file_event(HT_MMAP, 0, file, true);
}

/* the process has more than one thread now: a fork of it can race with a thread that changes its descriptors */
static __always_inline void mt_mark(u32 pid)
{
	u8 one = 1;
	if (bpf_map_lookup_elem(&mt_seen, &pid))
		return;
	if (bpf_map_update_elem(&mt_seen, &pid, &one, BPF_ANY))
		mark_dirty(0); /* the map is full: a later fork of this process cannot be flagged */
}

SEC("tp_btf/sched_process_fork")
int BPF_PROG(h_fork, struct task_struct *parent, struct task_struct *child)
{
	/* Kernel threads hold no user files and start with CLONE_FS | CLONE_FILES and NULL mm;
	 * skip them so kthreadd (pid 2) is never placed in a sharing group while a kthread lives. */
	if ((BPF_CORE_READ(parent, flags) & PF_KTHREAD) || (BPF_CORE_READ(child, flags) & PF_KTHREAD))
		return 0;
	u32 ppid = BPF_CORE_READ(parent, tgid);
	u32 cpid = BPF_CORE_READ(child, tgid);
	if (ppid == cpid) {
		/* A thread of the same process. A thread with a folder table of its own (no CLONE_FS) changes folders in a table that the process's other
		 * threads do not have, and one with a file table of its own (no CLONE_FILES) has a copy of every descriptor that no event made: the process is read again. */
		mt_mark(ppid);
		if ((BPF_CORE_READ(child, fs) != BPF_CORE_READ(parent, fs) || BPF_CORE_READ(child, files) != BPF_CORE_READ(parent, files)) && !ignored(ppid))
			return pid_event(HT_DIRTY, ppid, 0, 0);
		return 0;
	}
	u32 flags = 0;
	/* a child of the agent is sent too (the agent is not in the table, and the child may hold what the agent held) */
	if (ignored(ppid))
		flags |= HF_AGENT;
	struct files_struct *pfiles = BPF_CORE_READ(parent, files);
	struct fs_struct *pfs = BPF_CORE_READ(parent, fs);
	if ((pfiles && BPF_CORE_READ(child, files) == pfiles) || (pfs && BPF_CORE_READ(child, fs) == pfs))
		flags |= HF_SHARED;
	/* the child's file table is a copy that the kernel made before this event: a thread of the parent may have opened or closed a file since */
	struct signal_struct *sig = BPF_CORE_READ(parent, signal);
	if (bpf_map_lookup_elem(&mt_seen, &ppid) || (sig && BPF_CORE_READ(sig, live.counter) > 1))
		flags |= HF_MT;
	/* the address space is shared (a vfork, or CLONE_VM alone): mappings that either makes are the other's, until one execs */
	struct mm_struct *pmm = BPF_CORE_READ(parent, mm);
	if (pmm && BPF_CORE_READ(child, mm) == pmm)
		flags |= HF_VM;
	return pid_event(HT_FORK, ppid, cpid, flags);
}

SEC("tp_btf/sched_process_exit")
int BPF_PROG(h_exit, struct task_struct *p)
{
	/* the signal's thread count is already lower by this thread: zero means that it was the last one (the kernel's own group_dead) */
	struct signal_struct *sig = BPF_CORE_READ(p, signal);
	if (!sig || BPF_CORE_READ(sig, live.counter) != 0)
		return 0;
	u32 pid = BPF_CORE_READ(p, tgid);
	bpf_map_delete_elem(&mt_seen, &pid);
	bpf_map_delete_elem(&busy, &pid);
	if (ignored(pid))
		return 0;
	return pid_event(HT_EXIT, pid, 0, 0);
}

/* ---- inodes that move ---- */

SEC("fentry/vfs_rename")
int BPF_PROG(h_rename_begin, struct renamedata *rd)
{
	__sync_fetch_and_add(&rename_busy, 1);
	return 0;
}

SEC("fexit/vfs_rename")
int BPF_PROG(h_rename_end, struct renamedata *rd, int ret)
{
	__sync_fetch_and_add(&rename_gen, 1);
#pragma unroll
	for (int i = 0; i < 16; i++) {
		int v = rename_busy;
		if (v <= 0)
			break;
		if (__sync_val_compare_and_swap(&rename_busy, v, v - 1) == v)
			break;
	}
	return 0;
}

static __always_inline void moved_event(u32 pid, struct dentry *d)
{
	struct holders_rec *r = rbegin_hdr();
	if (!r) {
		lost(HT_MOVED, pid, 0);
		return;
	}
	if (!fill(r, d, false)) {
		bpf_ringbuf_discard(r, 0);
		return;
	}
	bpf_get_current_comm(r->comm, sizeof(r->comm));
	rsend(r, HT_MOVED, pid, 0, 0);
}

/*
 * A dentry moves to another folder in a way that is not a `vfs_rename` of this kernel's own (a network filesystem's silly rename, a rename that a
 * filesystem does by itself): `d_move` is the one function that they all end in. A move that only changes the name (same parent) changes no chain.
 * The join of a disconnected alias (`__d_unalias`, used by open by handle) does not pass here: see the docs ("What is not proven").
 */
SEC("fentry/d_move")
int BPF_PROG(h_d_move, struct dentry *dentry, struct dentry *target)
{
	if (BPF_CORE_READ(dentry, d_parent) == BPF_CORE_READ(target, d_parent))
		return 0;
	u32 pid = cur_tgid();
	moved_event(pid, dentry);
	moved_event(pid, target);
	return 0;
}

SEC("fentry/security_inode_rename")
int BPF_PROG(h_rename, struct inode *old_dir, struct dentry *old_dentry, struct inode *new_dir, struct dentry *new_dentry, unsigned int flags)
{
	if (old_dir == new_dir)
		return 0; /* a rename inside one folder keeps every chain */
	u32 pid = cur_tgid();
	moved_event(pid, old_dentry);
	if (flags & 2 /* RENAME_EXCHANGE */)
		moved_event(pid, new_dentry);
	return 0;
}

/* ---- files in flight: queued in messages on unix sockets when the helper started ---- */

struct walk_ctx {
	struct sk_buff *cur;
	void *head;
	u32 ghosts;
};
struct fpl_ctx {
	struct file **arr;
	u32 count;
};

#define S_IFSOCK 0140000

/* The unix socket that this file is, or NULL. */
static __always_inline struct sock *unix_sock_of(struct file *f)
{
	struct inode *ino = BPF_CORE_READ(f, f_inode);
	if (!ino || (BPF_CORE_READ(ino, i_mode) & S_IFMT) != S_IFSOCK)
		return NULL;
	struct socket *so = (struct socket *)BPF_CORE_READ(f, private_data);
	if (!so)
		return NULL;
	struct sock *sk = BPF_CORE_READ(so, sk);
	if (!sk || BPF_CORE_READ(sk, __sk_common.skc_family) != 1 /* AF_UNIX */)
		return NULL;
	return sk;
}

/* A unix socket was found: say in which network namespace it is. The helper reads the unix sockets of each namespace that it knows (iter/unix is per namespace)
 * and, when a socket is in another one, the files in flight in that socket are not known. 0 = it cannot be told on this kernel. */
static __always_inline void sock_netns_event(struct file *f)
{
	struct sock *sk = unix_sock_of(f);
	if (!sk)
		return;
	u32 inum = 0;
	if (bpf_core_field_exists(sk->__sk_common.skc_net)) {
		struct net *net = BPF_CORE_READ(sk, __sk_common.skc_net.net);
		if (net && bpf_core_field_exists(net->ns.inum))
			inum = BPF_CORE_READ(net, ns.inum);
	}
	struct holders_rec *r = rbegin_hdr();
	if (!r) {
		count(HS_STICKY_LOST);
		return;
	}
	r->flags = 0;
	r->nchain = 0;
	r->dev = 0;
	r->ino = 0;
	r->key = 0;
	r->comm[0] = 0;
	rsend(r, HT_NETNS, 0, inum, 0);
}

static __always_inline void ghost_event(struct file *f)
{
	struct holders_rec *r = rbegin_full();
	if (!r) {
		lost(HT_GHOST, 0, 0);
		count(HS_STICKY_LOST); /* a file in flight that is not in the table: nothing can read it again */
		return;
	}
	if (!fill(r, BPF_CORE_READ(f, f_path.dentry), true)) {
		bpf_ringbuf_discard(r, 0);
		return;
	}
	r->comm[0] = 0;
	rsend(r, HT_GHOST, 0, 0, 0);
}

static long ghost_file_cb(u32 i, struct fpl_ctx *c)
{
	if (i >= c->count)
		return 1;
	struct file *f = NULL;
	if (bpf_probe_read_kernel(&f, sizeof(f), c->arr + i))
		return 1;
	if (f) {
		sock_netns_event(f);
		ghost_event(f);
	}
	return 0;
}

static long walk_cb(u32 i, struct walk_ctx *w)
{
	struct sk_buff *skb = w->cur;
	if (!skb || (void *)skb == w->head)
		return 1;
	struct unix_skb_parms *cb = (struct unix_skb_parms *)&skb->cb;
	struct scm_fp_list *fpl = BPF_CORE_READ(cb, fp);
	if (fpl) {
		struct fpl_ctx c;
		c.arr = (struct file **)&fpl->fp;
		c.count = BPF_CORE_READ(fpl, count);
		if (c.count > 253)
			c.count = 253;
		bpf_loop(253, ghost_file_cb, &c, 0);
	}
	w->cur = BPF_CORE_READ(skb, next);
	return 0;
}

/* Every file that is queued in a message (SCM_RIGHTS) on a unix socket of this network namespace: held by the kernel, by no process. The queue of a
 * socket is walked without its lock (the helper reads at start-up; a message that is read at the same moment is read by its receiver, which holds the file). */
SEC("iter/unix")
int snap_unix(struct bpf_iter__unix *ctx)
{
	struct unix_sock *us = ctx->unix_sk;
	if (!us)
		return 0;
	struct sock *sk = (struct sock *)us;
	struct walk_ctx w;
	w.head = (void *)&sk->sk_receive_queue;
	w.cur = BPF_CORE_READ(sk, sk_receive_queue.next);
	w.ghosts = 0;
	long n = bpf_loop(8192, walk_cb, &w, 0);
	if (n >= 8192 && w.cur && (void *)w.cur != w.head)
		count(HS_STICKY_LOST); /* a queue that long was not read to its end */
	return 0;
}

/* ---- snapshots: the same facts, read from the kernel for one process ---- */

static __always_inline int snap_file(u16 type, u32 aux, struct task_struct *task, struct file *file)
{
	if (!task || !file)
		return 0;
	u32 pid = BPF_CORE_READ(task, tgid);
	sock_netns_event(file); /* (every unix socket of every process, the agent's too: the helper must know their namespaces) */
	if (ignored(pid))
		return 0;
	if (is_uring(file)) {
		struct holders_rec *u = rbegin_hdr();
		if (!u) {
			lost(HT_SURING, pid, 0);
			return 0;
		}
		u->flags = 0;
		u->nchain = 0;
		u->dev = 0;
		u->ino = 0;
		u->key = 0;
		BPF_CORE_READ_STR_INTO(&u->comm, task, comm);
		rsend(u, HT_SURING, pid, uring_has_files(file) ? 1 : 0, 0);
		return 0;
	}
	struct holders_rec *r = rbegin_full();
	if (!r) {
		lost(type, pid, aux);
		return 0;
	}
	if (!fill(r, BPF_CORE_READ(file, f_path.dentry), true)) {
		bpf_ringbuf_discard(r, 0);
		return 0;
	}
	BPF_CORE_READ_STR_INTO(&r->comm, task, comm);
	rsend(r, type, pid, aux, 0);
	return 0;
}

/* a record of a snapshot about a dentry (a folder or the executable of a task) */
static __always_inline void snap_dentry(u16 type, struct task_struct *task, struct dentry *d, u64 key)
{
	u32 pid = BPF_CORE_READ(task, tgid);
	struct holders_rec *r = rbegin_full();
	if (!r) {
		lost(type, pid, 0);
		return;
	}
	if (!fill(r, d, true)) {
		bpf_ringbuf_discard(r, 0);
		return;
	}
	r->key = key;
	BPF_CORE_READ_STR_INTO(&r->comm, task, comm);
	rsend(r, type, pid, 0, 0);
}

SEC("iter/task_file")
int snap_files(struct bpf_iter__task_file *ctx)
{
	return snap_file(HT_SFD, ctx->fd, ctx->task, ctx->file);
}

SEC("iter/task_vma")
int snap_vmas(struct bpf_iter__task_vma *ctx)
{
	struct vm_area_struct *vma = ctx->vma;
	if (!vma)
		return 0;
	return snap_file(HT_SMMAP, 0, ctx->task, BPF_CORE_READ(vma, vm_file));
}

SEC("iter/task")
int snap_tasks(struct bpf_iter__task *ctx)
{
	struct task_struct *task = ctx->task;
	if (!task)
		return 0;
	struct task_struct *leader = BPF_CORE_READ(task, group_leader);
	u32 pid = BPF_CORE_READ(task, tgid);
	reads_inc(pid); /* a read of this process ran: see dup_exit */
	if (ignored(pid))
		return 0;
	if (task != leader)
		mt_mark(pid); /* the process has more than one thread */
	/* BSD process accounting of the pid namespace of this task: the kernel keeps its file open, whoever started it and whenever (acct that was on before the helper) */
	if (task == leader) {
		struct pid_namespace *pns = NULL;
		struct pid *tp = BPF_CORE_READ(task, thread_pid);
		u32 lvl = tp ? BPF_CORE_READ(tp, level) : 0;
		if (tp && lvl < 32) {
			/* the pid namespace that the task is in now: thread_pid->numbers[level].ns (pid_ns_for_children is the one of its future children) */
			struct upid u0;
			u64 base = (u64)tp; /* (a number: a pointer into a BTF structure cannot have a variable added) */
			u64 off = bpf_core_field_offset(tp->numbers) + (u64)lvl * bpf_core_type_size(struct upid) + bpf_core_field_offset(u0.ns);
			if (bpf_probe_read_kernel(&pns, sizeof(pns), (void *)(base + off)))
				pns = NULL;
		}
		if (!pns) {
			struct nsproxy *nsp = BPF_CORE_READ(task, nsproxy);
			pns = nsp ? BPF_CORE_READ(nsp, pid_ns_for_children) : NULL;
		}
		if (pns && bpf_core_field_exists(pns->bacct)) {
			struct bsd_acct_struct *bac = BPF_CORE_READ(pns, bacct);
			if (bac && bpf_core_field_exists(bac->file)) {
				struct file *af = BPF_CORE_READ(bac, file);
				if (af)
					ghost_event(af);
			} else if (bac) {
				pid_event(HT_STICKY, pid, 3, 0); /* process accounting is on and its file is not in this kernel's BTF: a reason that stays */
			}
		} else if (pns && !bpf_core_field_exists(pns->bacct)) {
			/* a kernel with CONFIG_BSD_PROCESS_ACCT has the field; one without it has no accounting: nothing to say */
		}
	}
	/* every distinct fs_struct of the process (a thread may have one of its own); the key tells them apart */
	struct fs_struct *fs = BPF_CORE_READ(task, fs);
	if (fs && (task == leader || fs != BPF_CORE_READ(leader, fs))) {
		snap_dentry(HT_SCWD, task, BPF_CORE_READ(fs, pwd.dentry), (u64)fs);
		snap_dentry(HT_SROOT, task, BPF_CORE_READ(fs, root.dentry), (u64)fs);
	}
	struct mm_struct *mm = BPF_CORE_READ(task, mm);
	if (mm && (task == leader || mm != BPF_CORE_READ(leader, mm))) {
		struct file *exe = BPF_CORE_READ(mm, exe_file);
		if (exe)
			snap_dentry(HT_SEXE, task, BPF_CORE_READ(exe, f_path.dentry), 0);
	}
	return 0;
}

char LICENSE[] SEC("license") = "GPL";
