// Bringing a save back when program parts load somewhere else than in the saved process (after a restart of Windows).
// where libraries are: Windows' choice, or ours (start.cpp)
bool libArea(u64 v){return v>=0x7ff000000000&&v<0x7fffffffffff||v>>36==0x232;}
struct Mov{u64 a,b,to;};std::vector<Mov>movedAll;u64 nowAt(u64 v){for(auto&m:movedAll)if(v>=m.a&&v<m.b)return v-m.a+m.to;return v;}template<class T>void nowAtP(T&p){p=(T)nowAt((u64)p);}
// each part's C library keeps function addresses scrambled with a secret number that comes back with the saved memory
std::vector<u64>cookies;struct LowK{u64 k,a,b;int plain;};std::vector<LowK>lowKeys;struct HomeK{u64 k,a,b;};std::vector<HomeK>homeKeys;u64 recoded=0;
void findCookies(){struct Q{u64 at,off;};std::vector<Q>q;auto was=_ftelli64(rf_);for(auto&m:rm){if(!m.own)continue;char*b=(char*)GetModuleHandleA(m.path);if(!b)b=(char*)m.at;auto nt=(IMAGE_NT_HEADERS64*)(b+((IMAGE_DOS_HEADER*)b)->e_lfanew);auto&d=nt->OptionalHeader.DataDirectory[10];if(!d.VirtualAddress||*(u32*)(b+d.VirtualAddress)<0x60)continue;u64 at=*(u64*)(b+d.VirtualAddress+0x58),o=0;if(!at)continue;
  for(auto&x:rp){if(x.kind==1)continue;if(x.kind==2&&at>=x.at&&at+8<=x.at+x.n){u64 c=0;_fseeki64(rf_,was+o+at-x.at,SEEK_SET);fread(&c,8,1,rf_);bool dup=false;for(u64 k:cookies)dup|=k==c;if(c)homeKeys.push_back({c,m.at,m.at+m.n});if(c&&c!=0x2B992DDFA232ull&&((c&63)<=1||(c&63)>=48)){bool all=strstr(m.path,"g_ucrtbase")!=0;lowKeys.push_back({c,all?0:m.at,all?~0ull:m.at+m.n,0});}if(c&&c!=0x2B992DDFA232ull&&!dup)cookies.push_back(c);break;}o+=x.n;}}
 lowKeys.push_back({0x5a5a00005a5aull,0,~0ull,1});// our own EncodePointer
 _fseeki64(rf_,was,SEEK_SET);{std::string l;char q[20];for(u64 k:cookies){sprintf(q," %llu",k&63);l+=q;}LOG("secret numbers found: %zu, turns%s; %zu look plain\n",cookies.size(),l.c_str(),lowKeys.size());}}
u64 recode(u64 v){for(u64 k:cookies){int r=k&63;u64 x=v^k,p=r?x>>r|x<<(64-r):x;if(p<0x10000||p>=0x7fffffffffff)continue;u64 q=nowAt(p);if(q==p)continue;recoded++;return (r?q<<r|q>>(64-r):q)^k;}return v;}
// a few secret numbers leave the scrambled address looking like a plain one: only believe those that lead to the start of a function
bool codeStart(u64 q){MEMORY_BASIC_INFORMATION i;if(!VirtualQuery((void*)q,&i,sizeof i)||i.State!=MEM_COMMIT||!(i.Protect&0xf0))return false;DWORD64 b;auto f=RtlLookupFunctionEntry(q,&b,0);if(f)return b+f->BeginAddress==q;if(q==(u64)i.BaseAddress)return true;auto c=((unsigned char*)q)[-1];return c==0xcc||c==0x90||c==0xc3||c==0;}
std::string where_(u64 q){HMODULE m=0;char p[300]="?",o[340];GetModuleHandleExA(6,(char*)q,&m);GetModuleFileNameA(m,p,300);char*f=strrchr(p,'\\');sprintf(o,"%s+%llx",f?f+1:p,q-(u64)m);return o;}
// a scrambled address can also look like one in the game's own memory: only leave it alone if there really is memory
bool inMemory(u64 v){static std::vector<std::pair<u64,u64>>s;if(s.empty()){for(auto&x:rp)s.push_back({x.at,x.at+x.n});std::sort(s.begin(),s.end());}auto i=std::upper_bound(s.begin(),s.end(),std::make_pair(v,~0ull));return i!=s.begin()&&v<(--i)->second;}
u64 recodedLow=0;u64 recodeLow(u64 v){bool own=v>>41==0x10;for(auto&K:lowKeys){u64 k=K.k;int r=K.plain?0:k&63;u64 x=v^k,p=r?x>>r|x<<(64-r):x;if(p&(K.plain?3:15)||(own?!libArea(p):p<0x10000)||p>=0x7fffffffffff)continue;u64 q=nowAt(p);if(q==p)continue;if(q<K.a||q>=K.b||!codeStart(q)||own&&inMemory(v))continue;recodedLow++;if(recodedLow<40)LOG("low scrambled address: %s\n",where_(q).c_str());return (r?q<<r|q>>(64-r):q)^k;}return v;}
const char*thePath(const char*p){static char o[300];const char*a=getenv("REC_ALIAS");if(!a)return p;const char*s=strchr(a,'|');size_t n=s-a;if(_strnicmp(p,a,n))return p;sprintf(o,"%s%s",s+1,p+n);return o;}// tests: the same game files under another folder
// NVIDIA's calls live in a second file that is only loaded when asked for
void nvidiaIn(){for(auto&m:rm){const char*f=strrchr(m.path,'\\');if(!f||_stricmp(f+1,"nvapi64.dll"))continue;HMODULE n=LoadLibraryA(m.path);if(auto q=n?(void*(*)(u32))GetProcAddress(n,"nvapi_QueryInterface"):0)q(0x0150E828);}}
// Loads one part again. It can need others from its own folder, where Windows only looks when asked to.
HMODULE atPlace(const char*,u64,bool);
HMODULE partBack(ModS&m){const char*f=strrchr(m.path,'\\');f=f?f+1:m.path;HMODULE n=0;
 if(!_stricmp(f,"mono-2.0-bdwgc.dll")){HMODULE t=LoadLibraryExA(m.path,0,DONT_RESOLVE_DLL_REFERENCES);bool same=(u64)t==m.at;if(t)FreeLibrary(t);if(!same)n=atPlace(m.path,m.at,m.own);LOG("Mono looks functions up by address; at its old place: %s\n",same||(u64)n==m.at?"yes":"NO");if(n)GetModuleFileNameA(n,m.path,300);}
 if(!n)n=LoadLibraryA(m.path);if(!n)n=LoadLibraryExA(m.path,0,LOAD_WITH_ALTERED_SEARCH_PATH);return n;}
// the graphics driver's own files come back with the graphics
bool ofDriver(const char*p){return strstr(p,"DriverStore")||strstr(p,"NVIDIA")&&!strstr(p,"PhysX");}
void partsBack(){int bad=0,mv=0;nvidiaIn();for(auto&m:rm){char t[300];strcpy(t,thePath(m.path));strcpy(m.path,t);}
 // everything a part needs is in this list too, wherever it is: a part that fails is tried again once others are there
 for(int more=1,k=0;more;k++){more=0;int left=0;for(auto&m:rm)if(!GetModuleHandleA(m.path)&&(m.own||!ofDriver(m.path))){if(partBack(m)){more=1;if(k)LOG("loaded once others were there: %s\n",m.path);}else left++;}if(!left)break;}
 for(auto&m:rm){const char*f=strrchr(m.path,'\\');f=f?f+1:m.path;bool need=m.own||outside(m.path);HMODULE n=GetModuleHandleA(m.path);if(!n){bool d=!need&&ofDriver(m.path);if(!d){SetLastError(0);LoadLibraryExA(m.path,0,LOAD_WITH_ALTERED_SEARCH_PATH);LOG("%s: %s (%lu)\n",need?"part missing":"not loaded",m.path,GetLastError());}bad+=need;continue;}
  auto nt=(IMAGE_NT_HEADERS64*)((char*)n+((IMAGE_DOS_HEADER*)n)->e_lfanew);if(m.stamp&&nt->FileHeader.TimeDateStamp!=m.stamp||nt->OptionalHeader.SizeOfImage!=m.n){LOG("different build: %s\n",f);if(need)bad++;}
  if((u64)n!=m.at){movedAll.push_back({m.at,m.at+m.n,(u64)n});shift[m.at]={m.at+m.n,(u64)n};mv++;LOG("moved: %s %llx -> %p%s\n",f,m.at,n,m.own?" (game)":"");m.at=(u64)n;}}
 LOG("parts moved: %d of %zu\n",mv,rm.size());if(bad)ExitProcess(5);if(!mv)return;
 for(auto&x:rp)if(x.kind==2)x.at=nowAt(x.at);for(auto&a:rc)a=nowAt(a);for(auto&x:rf){nowAtP(x.cb);nowAtP(x.ctx);}for(auto&w:rw){w.proc=nowAt(w.proc);w.cproc=nowAt(w.cproc);w.user=nowAt(w.user);}for(auto&x:rtm)nowAtP(x.f);H.uef=nowAt(H.uef);for(auto&x:H.flsCb)x=nowAt(x);for(auto&x:H.notif)x=nowAt(x);
#ifndef NO_STEAM_LIST
 for(int k=0;k<H.st.nc;k++)H.st.c[k].obj=nowAt(H.st.c[k].obj);
#endif
 findCookies();}
// the C++ library inside a part keeps Windows' function addresses in that part's own data, only XORed with its secret
u64 recodedHome=0;u64 recodeHome(u64 v,u64 k){u64 p=v^k;if(p<0x10000||p>=0x7fffffffffff)return v;u64 q=nowAt(p);if(q==p||!codeStart(q))return v;if(recodedHome++<200)LOG("own-data address: %s\n",where_(q).c_str());return q^k;}
// a part below 4 GB: any 32-bit number can look like an address in it, so only believe its start, the start of a function, or aligned data past its header
bool lowPart(u64 v,u64 old,u64 now){if(v==old)return true;u64 q=v-old+now;MEMORY_BASIC_INFORMATION i;bool ok=v-old>=0x1000&&VirtualQuery((void*)q,&i,sizeof i)&&i.State==MEM_COMMIT&&((i.Protect&0xf0)?codeStart(q):v%8==0);static int k=0;if(k++<40)LOG("low part: %llx %s %s\n",v,where_(q).c_str(),ok?"moved":"left as a number");return ok;}
// parts that only load once the graphics are up (the card's own files): looked at once more just before the memory is corrected
void lateParts(){static bool done=false;if(done)return;done=true;int k=0;for(auto&m:rm){HMODULE n=GetModuleHandleA(m.path);if(!n||(u64)n==m.at)continue;auto nt=(IMAGE_NT_HEADERS64*)((char*)n+((IMAGE_DOS_HEADER*)n)->e_lfanew);if(m.stamp&&nt->FileHeader.TimeDateStamp!=m.stamp||nt->OptionalHeader.SizeOfImage!=m.n)LOG("different build: %s\n",m.path);movedAll.push_back({m.at,m.at+m.n,(u64)n});shift[m.at]={m.at+m.n,(u64)n};LOG("moved, seen late: %s %llx -> %p\n",strrchr(m.path,'\\')+1,m.at,n);m.at=(u64)n;k++;}for(auto&m:rm)if(!GetModuleHandleA(m.path))LOG("never loaded again: %s\n",m.path);LOG("late parts: %d\n",k);}
// small compiled programs (Unreal's particle effects) hold function addresses that start in the middle of a slot
u64 halfway=0;void fixHalf(char*at){u64 v;memcpy(&v,at,8);u64 q=nowAt(v);if(q==v||!codeStart(q))return;HMODULE m=0;GetModuleHandleExA(6,(char*)q,&m);bool own=false;for(auto&x:rm)if(x.at==(u64)m)own=x.own;if(!own)return;memcpy(at,&q,8);if(halfway++<200)LOG("half-slot address: %s\n",where_(q).c_str());}
// machine code the game made while running: an address follows "load this number" (or a call through r11 and a length byte, or a jump to the address right behind it), at any position
// all: also in whole slots, for pages that fixWordsMoved leaves out because the game can't write to them
u64 inCode=0;void fixCode(char*at,u64 n,bool all=false){auto b=(unsigned char*)at;if(all&&n>=8)*(u64*)at=nowAt(*(u64*)at);for(u64 i=8;i+8<=n;i++){if(b[i+6]||b[i+7]||b[i+5]!=0x7f&&b[i+5]!=0x23)continue;bool load=(b[i-2]==0x48||b[i-2]==0x49)&&b[i-1]>=0xb8&&b[i-1]<=0xbf,tail=b[i-4]==0x41&&b[i-3]==0xff&&b[i-2]==0xd3&&b[i-1]==8;u32 z;memcpy(&z,b+i-4,4);bool jump=i>=6&&b[i-6]==0xff&&b[i-5]==0x25&&!z;if(i%8==0?!all:!load&&!tail&&!jump)continue;u64 v;memcpy(&v,at+i,8);u64 q=nowAt(v);if(q!=v){memcpy(at+i,&q,8);inCode++;i+=7;}}}
// Small jumps that a part puts in front of Windows' functions begin with that function's own first instructions, which can say how far away something is
// (jump through [there], jump or call there). When that moved out of reach, they go by way of a page of ours close by: 16 bytes for each.
struct Near{char*p=0;u32 used=0;};std::vector<Near>nears;
char*nearSlot(u64 by){for(auto&q:nears)if(q.used+16<=4096&&llabs((long long)((u64)q.p-by))<0x70000000){q.used+=16;return q.p+q.used-16;}
 for(u64 d=0x10000;d<0x70000000;d+=0x10000)for(int s=0;s<2;s++){u64 a=(s?by+d:by-d)&~0xffffull;MEMORY_BASIC_INFORMATION i;if(!VirtualQuery((void*)a,&i,sizeof i)||i.State!=MEM_FREE||i.RegionSize<0x10000)continue;char*p=(char*)VirtualAlloc((void*)a,4096,MEM_RESERVE|MEM_COMMIT,PAGE_EXECUTE_READWRITE);if(!p)continue;regs[a]=4096;Near q;q.p=p;q.used=16;nears.push_back(q);return p;}return 0;}
void fixNear(char*at,u64 n){auto b=(unsigned char*)at;int k=0;DWORD o=0;auto say=[&](u64 q){if(k++<20)LOG("jump by distance: %llx to %s\n",(u64)b,where_(q).c_str());};
 for(u64 i=0;i+6<=n;i++){bool far_=b[i]==0xff&&(b[i+1]==0x25||b[i+1]==0x15),rel=b[i]==0xe9||b[i]==0xe8;if(!far_&&!rel)continue;int l=far_?6:5;int d;memcpy(&d,b+i+l-4,4);u64 t=(u64)b+i+l+d,q=nowAt(t);if(q==t)continue;
  if(rel&&!codeStart(q))continue;MEMORY_BASIC_INFORMATION m;if(!VirtualQuery((void*)q,&m,sizeof m)||m.State!=MEM_COMMIT||m.Protect&(PAGE_NOACCESS|PAGE_GUARD))continue;
  long long e=(long long)(q-((u64)b+i+l));if(e!=(int)e){char*s=nearSlot((u64)b+i);if(!s){LOG("no room near %p\n",b+i);continue;}if(far_)*(u64*)s=*(u64*)q;else{memcpy(s,"\xff\x25\2\0\0\0\xcc\xcc",8);*(u64*)(s+8)=q;}e=(long long)((u64)s-((u64)b+i+l));}
  if(!o)VirtualProtect(at,n,PAGE_EXECUTE_READWRITE,&o);d=(int)e;memcpy(b+i+l-4,&d,4);say(q);i+=l-1;}
 if(o)VirtualProtect(at,n,o,&o);}
// Unreal's hash tables hold {number, unused gap, one or two pointers, link, bucket} with bucket = the number's low bits: again old bytes in the gap can make an address of it.
// Real addresses can fit that by chance, so an entry next to it has to fit too, or it has to be the only one in its bucket and point to the game's own memory.
// w: words in an entry. bucketBits gives how many low bits fit (0: it isn't one)
int bucketBits(const u64*e,int w){u32 key=(u32)e[0],next=(u32)e[w-1],b=e[w-1]>>32;if(!b||b>>24||next!=~0u&&next>>24)return 0;u32 d=key^b;int t=d?__builtin_ctz(d):32;return t<32&&b>>t?0:t;}
bool entryOf(const u64*e,int w,u64 before,u64 after){int t=bucketBits(e,w);if(t<8)return false;u64 b=e[w-1]>>32;int p=before>=(u64)w&&e[-1]>>32!=b?bucketBits(e-w,w):0,n=after>=(u64)w*2&&e[2*w-1]>>32!=b?bucketBits(e+w,w):0;
 if(t>=12&&(p>=12||n>=12||(u32)e[w-1]==~0u&&e[1]>>40==0x21))return true;return w==3&&p>=8&&n>=8;}
// before, after: words there are before this one, and from it on
bool inTable(const u64*e,u64 before,u64 after){return after>=3&&entryOf(e,3,before,after)||after>=4&&entryOf(e,4,before,after);}
// in the game's own memory, pointers into a thread's private storage are whole slots; tags and text over an old one mostly aren't (on a stack they can point anywhere)
bool threadBlock(u64 at){for(auto&x:movedAll)if(at>=x.a&&at<x.b)return false;return true;}
// newer Unity: the number is the pointer mixed (MurmurHash3's last step) and folded to 32 bits
u32 mixed(u64 k){k^=k>>33;k*=0xff51afd7ed558ccdull;k^=k>>33;k*=0xc4ceb9fe1a85ec53ull;k^=k>>33;return (u32)(k%0xffffffffull);}
u64 listNumbers=0,tableNumbers=0;void fixWordsMoved(char*at,u64 n){lateParts();u64 hk=0;for(auto&h:homeKeys)if((u64)at>=h.a&&(u64)at<h.b)hk=h.k;bool any=!movedAll.empty();if(any)for(auto&x:rp)if(x.at==(u64)at&&x.kind==0&&(x.prot&0xf0))fixCode(at,n);for(u64 i=0;i+8<=n;i+=8){u64&v=*(u64*)(at+i);if(any&&i+12<=n){u32 hi=*(u32*)(at+i+8);if(libArea((u64)hi<<32))fixHalf(at+i+4);}if(v<0x10000)continue;
 // Unity's lists hold {number, unused gap, pointer} with number = pointer * constant (low 2 bits aside): with old bytes in the gap it can look like an address
 if(any&&libArea(v)&&i+16<=n){u64 nx=*(u64*)(at+i+8);if(nx>>40==0x21&&!(((u32)v^(u32)nx*0x5497FDB5u)&~3u)||nx&&!(((u32)v^mixed(nx))&~3u)){listNumbers++;continue;}}
 if(any&&libArea(v)&&inTable(&v,i/8,(n-i)/8)){tableNumbers++;continue;}
 auto k=swapTo.find(v);if(k!=swapTo.end()){hitc[v]++;v=k->second;patched++;continue;}if(v>=0x7fffffffffff){if(any){u64 o=v;if(hk)v=recodeHome(v,hk);if(v==o)v=recode(v);}continue;}if(!shift.empty()){auto j=shift.upper_bound(v);if(j!=shift.begin()){--j;if(v<j->second.first&&(j->first>>32||lowPart(v,j->first,j->second.second))&&(libArea(v)||!(v&7)||(u64)at>>41!=0x10||!threadBlock(j->first))){v=v-j->first+j->second.second;shifted++;continue;}}}if(hk){u64 o=v;v=recodeHome(v,hk);if(v!=o)continue;}if(!lowKeys.empty())v=recodeLow(v);}}
