#pragma once
#include <string>
#include <cstring>
#include <cstdint>
typedef uint32_t u32; typedef uint64_t u64;
enum Op:u32{ BUF=1,TEX1,TEX2,TEX3,SRV,UAV,RTV,DSV,LAYOUT,SH_VS,SH_HS,SH_DS,SH_GS,SH_PS,SH_CS,BLEND,DSS,RASTER,SAMPLER, DATA=40,FRAME,ENDFRAME,EXPECT,NOTE,
 S_SHADER=60,S_CB,S_SRV,S_SAMP,S_LAYOUT,S_VB,S_IB,S_PT,S_OM,S_BLEND,S_DSS,S_RS,S_VP,S_SCISSOR,S_CSUAV,
 DRAW=100,DRAWI,DRAWIN,DRAWN,DRAWIIND,DRAWIND,DISP,DISPIND,COPY,COPYSUB,UPDATE,WRITE,CLEARRT,CLEARDS,CLEARUU,CLEARUF,MIPS,RESOLVE,COPYCOUNT,CLEARSTATE };
struct W{std::string b;template<class T>W&p(const T&v){b.append((const char*)&v,sizeof v);return*this;}W&raw(const void*d,size_t n){p((u32)n);b.append((const char*)d,n);return*this;}};
struct R{const char*c,*e;template<class T>T g(){T v{};if(c+sizeof v<=e)memcpy(&v,c,sizeof v);c+=sizeof v;return v;}const char*raw(u32&n){n=g<u32>();auto q=c;c+=n;return q;}};
// bytes per block and block side of a DXGI format
inline u32 fmtBytes(u32 f,u32&side){side=1;
 if(f>=70&&f<=72||f>=79&&f<=81){side=4;return 8;} if(f>=73&&f<=78||f>=82&&f<=84||f>=94&&f<=99){side=4;return 16;}
 if(f>=1&&f<=4)return 16; if(f>=5&&f<=8)return 12; if(f>=9&&f<=22)return 8; if(f>=23&&f<=47)return 4; if(f>=48&&f<=59)return 2; if(f>=60&&f<=65)return 1;
 if(f==67||f==89||f>=87&&f<=93)return 4; if(f==85||f==86||f==115)return 2; return 0;}
inline u64 hashB(const char*d,size_t n,u64 h=1469598103934665603ull){size_t i=0;for(;i+8<=n;i+=8){u64 v;memcpy(&v,d+i,8);h^=v;h*=1099511628211ull;h^=h>>29;}for(;i<n;i++){h^=(unsigned char)d[i];h*=1099511628211ull;}return h;}
struct Shape{u32 w,h,d,mips,layers,fmt,samples,buffer;};
inline void subSize(const Shape&s,u32 sub,u32&row,u32&rows,u32&slices){if(s.buffer){row=s.w;rows=slices=1;return;}u32 m=sub%s.mips,side,b=fmtBytes(s.fmt,side);auto mx=[](u32 v){return v?v:1u;};row=(mx(s.w>>m)+side-1)/side*b;rows=(mx(s.h>>m)+side-1)/side;slices=mx(s.d>>m);}
