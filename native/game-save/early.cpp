// While a new process is turning into the saved game, memory asked for by Windows' own threads must not come from the area the saved game will fill.
#include <windows.h>
#include <cstdlib>
typedef unsigned long long u64;
extern volatile int parking_;extern HANDLE goEv;void gate(const char*);bool mine(const void*);void*aGet(u64);void aPut(void*);LPVOID WINAPI aHeapAlloc(HANDLE,DWORD,SIZE_T);BOOL WINAPI aHeapFree(HANDLE,DWORD,LPVOID);
PVOID WINAPI aFlsGetValue(DWORD);static volatile bool post=false;static bool early(){if(post)return false;if(goEv&&WaitForSingleObject(goEv,0)==0)post=true;return !post;}
static void hold(const char*w){if(parking_){gate(w);if(!parking_&&!post&&goEv&&WaitForSingleObject(goEv,0)==0)post=true;}}
static LPVOID WINAPI newAlloc(HANDLE,DWORD f,SIZE_T n){hold("HeapAlloc");if(early())return HeapAlloc(GetProcessHeap(),f&HEAP_ZERO_MEMORY,n);void*p=aGet(n);if(p&&(f&HEAP_ZERO_MEMORY))memset(p,0,n);if(!p)SetLastError(ERROR_NOT_ENOUGH_MEMORY);return p;}
static BOOL WINAPI newFree(HANDLE,DWORD,LPVOID p){hold("HeapFree");if(!p)return 1;if(mine(p)&&!early())aPut(p);return 1;}
// Windows' own threads still carry the per-thread data of the libraries as they were before the saved game came back, under other slot numbers. Data that is not in the game's memory is from then: forget it.
struct alignas(16) Thr{CONTEXT cx;u64 fn,arg,fls[64];HANDLE real;DWORD tid;volatile int parked,back,dead,own,coinit;unsigned vtid;};Thr*me();extern"C" int sprintf(char*,const char*,...);extern volatile LONG forgot;volatile LONG forgot=0;
static PVOID WINAPI newFlsGet(DWORD i){hold("FlsGetValue");if(i<100||i>=164)return FlsGetValue(i);auto t=me();u64 v=t->fls[i-100];if(v&&!t->own&&v!=~0ull&&!mine((void*)v)&&!early()){InterlockedIncrement(&forgot);t->fls[i-100]=v=0;}SetLastError(0);return(void*)v;}
static void jump(void*from,void*to){unsigned char c[12]={0x48,0xb8,0,0,0,0,0,0,0,0,0xff,0xe0};memcpy(c+2,&to,8);DWORD o;VirtualProtect(from,12,PAGE_EXECUTE_READWRITE,&o);memcpy(from,c,12);VirtualProtect(from,12,o,&o);FlushInstructionCache(GetCurrentProcess(),from,12);}
static struct Put{Put(){char b[8];if(GetEnvironmentVariableA("REC_RESTORE",b,8)){jump((void*)aHeapAlloc,(void*)newAlloc);jump((void*)aHeapFree,(void*)newFree);jump((void*)aFlsGetValue,(void*)newFlsGet);}}}put_;
