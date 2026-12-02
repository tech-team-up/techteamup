/*
** TechTeamUp: every page SQLite reads goes through the connection's own page cache.
**
** SQLite (built with SQLITE_DIRECT_OVERFLOW_READ, its default and better-sqlite3's prebuilt
** binaries) reads the overflow pages of long values (a task's brief or context, a run's text)
** straight from the database file whenever its cache holds no unwritten change: in every read and
** at the start of every write. So a long value is never served from the app's own cache, however
** big that cache is: it comes from the host's file cache, or from the disk once a busy host has
** dropped it, and the app's one thread waits on the disk for a one-row read or update.
**
** SQLite only takes that shortcut when the file layer says it may read part of a page
** (SQLITE_IOCAP_SUBPAGE_READ, checked in sqlite3PagerDirectReadOk). This extension registers, as
** the default, a file layer that is the system's own in every respect except that it doesn't say
** so: overflow pages are then read like every other page, through the page cache. Nothing else in
** SQLite looks at that flag. Loaded once per process, it stays for the life of the process
** (SQLITE_OK_LOAD_PERMANENTLY) and applies to every connection opened after it.
*/
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1
#include <string.h>

#define VFS_NAME "ttu-cached-reads"
#define MAX_KINDS 16

static sqlite3_vfs *base = 0;
static sqlite3_vfs vfs;
static sqlite3_mutex *lock = 0;
/* The system layer has a few method tables (per kind of file and locking): one copy of each, with
** only the device characteristics changed. Entries are added under the lock and never change. */
static struct { const sqlite3_io_methods *from; sqlite3_io_methods to; } kinds[MAX_KINDS];
static int nKinds = 0;

static const sqlite3_io_methods *original(sqlite3_file *f){
  const sqlite3_io_methods *from = 0;
  int i;
  sqlite3_mutex_enter(lock);
  for(i = 0; i < nKinds; i++){
    if( &kinds[i].to == f->pMethods ){ from = kinds[i].from; break; }
  }
  sqlite3_mutex_leave(lock);
  return from;
}

static int deviceCharacteristics(sqlite3_file *f){
  const sqlite3_io_methods *from = original(f);
  int caps = (from && from->xDeviceCharacteristics) ? from->xDeviceCharacteristics(f) : 0;
  return caps & ~SQLITE_IOCAP_SUBPAGE_READ;
}

static const sqlite3_io_methods *ours(const sqlite3_io_methods *from){
  const sqlite3_io_methods *to = from;
  int i;
  sqlite3_mutex_enter(lock);
  for(i = 0; i < nKinds; i++){
    if( kinds[i].from == from ){ to = &kinds[i].to; break; }
  }
  if( i == nKinds && nKinds < MAX_KINDS ){
    kinds[nKinds].from = from;
    kinds[nKinds].to = *from;
    kinds[nKinds].to.xDeviceCharacteristics = deviceCharacteristics;
    to = &kinds[nKinds].to;
    nKinds++;
  }
  sqlite3_mutex_leave(lock);
  return to;
}

static int xOpen(sqlite3_vfs *v, sqlite3_filename name, sqlite3_file *f, int flags, int *out){
  int rc = base->xOpen(base, name, f, flags, out);
  (void)v;
  if( f->pMethods ) f->pMethods = ours(f->pMethods);
  return rc;
}
static int xDelete(sqlite3_vfs *v, const char *n, int s){ (void)v; return base->xDelete(base, n, s); }
static int xAccess(sqlite3_vfs *v, const char *n, int f, int *o){ (void)v; return base->xAccess(base, n, f, o); }
static int xFullPathname(sqlite3_vfs *v, const char *n, int k, char *o){ (void)v; return base->xFullPathname(base, n, k, o); }
static void *xDlOpen(sqlite3_vfs *v, const char *n){ (void)v; return base->xDlOpen(base, n); }
static void xDlError(sqlite3_vfs *v, int k, char *o){ (void)v; base->xDlError(base, k, o); }
static void (*xDlSym(sqlite3_vfs *v, void *h, const char *s))(void){ (void)v; return base->xDlSym(base, h, s); }
static void xDlClose(sqlite3_vfs *v, void *h){ (void)v; base->xDlClose(base, h); }
static int xRandomness(sqlite3_vfs *v, int k, char *o){ (void)v; return base->xRandomness(base, k, o); }
static int xSleep(sqlite3_vfs *v, int us){ (void)v; return base->xSleep(base, us); }
static int xCurrentTime(sqlite3_vfs *v, double *o){ (void)v; return base->xCurrentTime(base, o); }
static int xGetLastError(sqlite3_vfs *v, int k, char *o){ (void)v; return base->xGetLastError ? base->xGetLastError(base, k, o) : 0; }
static int xCurrentTimeInt64(sqlite3_vfs *v, sqlite3_int64 *o){ (void)v; return base->xCurrentTimeInt64(base, o); }
static int xSetSystemCall(sqlite3_vfs *v, const char *n, sqlite3_syscall_ptr p){ (void)v; return base->xSetSystemCall(base, n, p); }
static sqlite3_syscall_ptr xGetSystemCall(sqlite3_vfs *v, const char *n){ (void)v; return base->xGetSystemCall(base, n); }
static const char *xNextSystemCall(sqlite3_vfs *v, const char *n){ (void)v; return base->xNextSystemCall(base, n); }

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_cachedreads_init(sqlite3 *db, char **err, const sqlite3_api_routines *api){
  int rc;
  (void)db;
  SQLITE_EXTENSION_INIT2(api);
  if( sqlite3_vfs_find(VFS_NAME) ) return SQLITE_OK_LOAD_PERMANENTLY;
  base = sqlite3_vfs_find(0);
  if( !base || base->iVersion < 3 ){
    *err = sqlite3_mprintf("cachedreads: no system file layer to build on");
    return SQLITE_ERROR;
  }
  lock = sqlite3_mutex_alloc(SQLITE_MUTEX_FAST);
  if( !lock ) return SQLITE_NOMEM;
  memset(&vfs, 0, sizeof(vfs));
  vfs.iVersion = 3;
  vfs.szOsFile = base->szOsFile;
  vfs.mxPathname = base->mxPathname;
  vfs.zName = VFS_NAME;
  vfs.pAppData = base->pAppData;
  vfs.xOpen = xOpen;
  vfs.xDelete = xDelete;
  vfs.xAccess = xAccess;
  vfs.xFullPathname = xFullPathname;
  vfs.xDlOpen = xDlOpen;
  vfs.xDlError = xDlError;
  vfs.xDlSym = xDlSym;
  vfs.xDlClose = xDlClose;
  vfs.xRandomness = xRandomness;
  vfs.xSleep = xSleep;
  vfs.xCurrentTime = xCurrentTime;
  vfs.xGetLastError = xGetLastError;
  vfs.xCurrentTimeInt64 = xCurrentTimeInt64;
  vfs.xSetSystemCall = xSetSystemCall;
  vfs.xGetSystemCall = xGetSystemCall;
  vfs.xNextSystemCall = xNextSystemCall;
  rc = sqlite3_vfs_register(&vfs, 1);
  return rc == SQLITE_OK ? SQLITE_OK_LOAD_PERMANENTLY : rc;
}
