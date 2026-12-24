// Loaded into a D3D11 program at its start. Remembers how everything on the card was made; on request saves the contents and one frame of commands.
#define CINTERFACE
#define COBJMACROS
#include <map>
#include <windows.h>
#include <d3d11_1.h>
#include <d3d11_4.h>
#include <dxgi1_4.h>
#include <cstdio>
#include <vector>
#include <string>
#include <algorithm>
#include <unordered_map>
#include "common.h"
#undef min
#undef max
CRITICAL_SECTION cs;struct L{L(){EnterCriticalSection(&cs);}~L(){LeaveCriticalSection(&cs);}};
struct Obj{u32 op;std::string b;bool alive;void*p;};std::vector<Obj>objs(1);std::unordered_map<void*,u32>live;
HANDLE evCkpt,evReady,evSnap,evDone;FILE*out=0;bool rec=false;int inside=0;char dir[MAX_PATH],from_[MAX_PATH];/* dir: this run's folder, where it saves; from_: the save it was started from */FILE*lg;ID3D11Device*dev=0;ID3D11DeviceContext*ctx=0;u32 unsup[8]={};DWORD recThread=0;
#define LOG(...) do{fprintf(lg,__VA_ARGS__);fflush(lg);}while(0)
void emit(u32 op,const std::string&b){u64 n=b.size();fwrite(&op,4,1,out);fwrite(&n,8,1,out);fwrite(b.data(),1,n,out);}
struct Tomb{void**vt;LONG ref;u32 seq;};
HRESULT WINAPI tQ(Tomb*t,REFIID,void**o){*o=t;InterlockedIncrement(&t->ref);return S_OK;}ULONG WINAPI tA(Tomb*t){return InterlockedIncrement(&t->ref);}
ULONG WINAPI tR(Tomb*t){LONG r=InterlockedDecrement(&t->ref);if(!r){{L l;Obj&o=objs[t->seq];o.alive=false;auto i=live.find(o.p);if(i!=live.end()&&i->second==t->seq)live.erase(i);o.b.clear();o.b.shrink_to_fit();}delete t;}return r;}
void*tvt[3]={(void*)tQ,(void*)tA,(void*)tR};const GUID TG={0x7a1c9e10,0x55aa,0x4b1d,{1,2,3,4,5,6,7,8}};
u32 reg(void*p,u32 op,W&w){u32 s=objs.size();objs.push_back({op,w.b,true,p});live[p]=s;auto t=new Tomb{tvt,1,s};auto c=(ID3D11DeviceChild*)p;c->lpVtbl->SetPrivateDataInterface(c,TG,(IUnknown*)t);tR(t);if(rec){W e;e.p(s);e.b+=w.b;emit(op,e.b);}return s;}
bool known(void*p){return live.count(p);}
Shape shape(ID3D11Resource*r){Shape s={};D3D11_RESOURCE_DIMENSION t;r->lpVtbl->GetType(r,&t);s.samples=1;
 if(t==D3D11_RESOURCE_DIMENSION_BUFFER){D3D11_BUFFER_DESC d;((ID3D11Buffer*)r)->lpVtbl->GetDesc((ID3D11Buffer*)r,&d);s.buffer=1;s.w=d.ByteWidth;s.h=s.d=s.mips=s.layers=1;}
 if(t==D3D11_RESOURCE_DIMENSION_TEXTURE1D){D3D11_TEXTURE1D_DESC d;((ID3D11Texture1D*)r)->lpVtbl->GetDesc((ID3D11Texture1D*)r,&d);s={d.Width,1,1,d.MipLevels,d.ArraySize,(u32)d.Format,1,0};}
 if(t==D3D11_RESOURCE_DIMENSION_TEXTURE2D){D3D11_TEXTURE2D_DESC d;((ID3D11Texture2D*)r)->lpVtbl->GetDesc((ID3D11Texture2D*)r,&d);s={d.Width,d.Height,1,d.MipLevels,d.ArraySize,(u32)d.Format,d.SampleDesc.Count,0};}
 if(t==D3D11_RESOURCE_DIMENSION_TEXTURE3D){D3D11_TEXTURE3D_DESC d;((ID3D11Texture3D*)r)->lpVtbl->GetDesc((ID3D11Texture3D*)r,&d);s={d.Width,d.Height,d.Depth,d.MipLevels,1,(u32)d.Format,1,0};}return s;}
u32 idR(ID3D11Resource*r){if(!r)return 0;auto i=live.find(r);if(i!=live.end())return i->second;W w;D3D11_RESOURCE_DIMENSION t;r->lpVtbl->GetType(r,&t);
 if(t==D3D11_RESOURCE_DIMENSION_BUFFER){D3D11_BUFFER_DESC d;((ID3D11Buffer*)r)->lpVtbl->GetDesc((ID3D11Buffer*)r,&d);w.p(d);return reg(r,BUF,w);}
 if(t==D3D11_RESOURCE_DIMENSION_TEXTURE1D){D3D11_TEXTURE1D_DESC d;((ID3D11Texture1D*)r)->lpVtbl->GetDesc((ID3D11Texture1D*)r,&d);w.p(d);return reg(r,TEX1,w);}
 if(t==D3D11_RESOURCE_DIMENSION_TEXTURE2D){D3D11_TEXTURE2D_DESC d;((ID3D11Texture2D*)r)->lpVtbl->GetDesc((ID3D11Texture2D*)r,&d);w.p(d);return reg(r,TEX2,w);}
 D3D11_TEXTURE3D_DESC d;((ID3D11Texture3D*)r)->lpVtbl->GetDesc((ID3D11Texture3D*)r,&d);w.p(d);return reg(r,TEX3,w);}
#define VIEW(T,OP,DESC) u32 id(T*v){if(!v)return 0;auto i=live.find(v);if(i!=live.end())return i->second;ID3D11Resource*r;v->lpVtbl->GetResource(v,&r);DESC d;v->lpVtbl->GetDesc(v,&d);W w;w.p(idR(r)).p(d);r->lpVtbl->Release(r);return reg(v,OP,w);}
VIEW(ID3D11ShaderResourceView,SRV,D3D11_SHADER_RESOURCE_VIEW_DESC) VIEW(ID3D11UnorderedAccessView,UAV,D3D11_UNORDERED_ACCESS_VIEW_DESC) VIEW(ID3D11RenderTargetView,RTV,D3D11_RENDER_TARGET_VIEW_DESC) VIEW(ID3D11DepthStencilView,DSV,D3D11_DEPTH_STENCIL_VIEW_DESC)
#define STATE(T,OP,DESC) u32 id(T*v){if(!v)return 0;auto i=live.find(v);if(i!=live.end())return i->second;DESC d;v->lpVtbl->GetDesc(v,&d);W w;w.p(d);return reg(v,OP,w);}
STATE(ID3D11BlendState,BLEND,D3D11_BLEND_DESC) STATE(ID3D11DepthStencilState,DSS,D3D11_DEPTH_STENCIL_DESC) STATE(ID3D11RasterizerState,RASTER,D3D11_RASTERIZER_DESC) STATE(ID3D11SamplerState,SAMPLER,D3D11_SAMPLER_DESC)
u32 id(ID3D11Buffer*b){return idR((ID3D11Resource*)b);}
u32 idX(void*p){if(!p)return 0;auto i=live.find(p);if(i!=live.end())return i->second;unsup[0]++;return 0;} // a shader or layout made before we were there
void data(u32 seq,const Shape&s,u32 sub,const char*p,u32 rp,u32 dp,u32 how){u32 row,rows,sl;subSize(s,sub,row,rows,sl);u64 n=(u64)row*rows*sl;u64 tot=n+24;u32 op=how?WRITE:DATA;fwrite(&op,4,1,out);fwrite(&tot,8,1,out);u32 h[6]={seq,sub,row,rows,sl,how};fwrite(h,4,6,out);for(u32 z=0;z<sl;z++)for(u32 y=0;y<rows;y++)fwrite(p+(u64)z*dp+(u64)y*rp,1,row,out);}
void initial(u32 s,ID3D11Resource*r,const D3D11_SUBRESOURCE_DATA*i){if(!rec||!i)return;Shape h=shape(r);for(u32 k=0;k<h.mips*h.layers;k++)data(s,h,k,(const char*)i[k].pSysMem,h.buffer?h.w:i[k].SysMemPitch,i[k].SysMemSlicePitch,0);}
// ---- making things
#define DEVFN(name,args,call) HRESULT(WINAPI*o##name)args;HRESULT WINAPI h##name args
#define MADE(o) (SUCCEEDED(hr)&&(o)&&*(o)&&!known(*(o)))
DEVFN(CreateBuffer,(ID3D11Device*d,const D3D11_BUFFER_DESC*e,const D3D11_SUBRESOURCE_DATA*i,ID3D11Buffer**o),){HRESULT hr=oCreateBuffer(d,e,i,o);L l;if(MADE(o))initial(idR((ID3D11Resource*)*o),(ID3D11Resource*)*o,i);return hr;}
#define TEX(name,T,D) DEVFN(name,(ID3D11Device*d,const D*e,const D3D11_SUBRESOURCE_DATA*i,T**o),){HRESULT hr=o##name(d,e,i,o);L l;if(MADE(o))initial(idR((ID3D11Resource*)*o),(ID3D11Resource*)*o,i);return hr;}
TEX(CreateTexture1D,ID3D11Texture1D,D3D11_TEXTURE1D_DESC) TEX(CreateTexture2D,ID3D11Texture2D,D3D11_TEXTURE2D_DESC) TEX(CreateTexture3D,ID3D11Texture3D,D3D11_TEXTURE3D_DESC)
#define VW(name,T,D) DEVFN(name,(ID3D11Device*d,ID3D11Resource*r,const D*e,T**o),){HRESULT hr=o##name(d,r,e,o);L l;if(MADE(o))id(*o);return hr;}
VW(CreateShaderResourceView,ID3D11ShaderResourceView,D3D11_SHADER_RESOURCE_VIEW_DESC) VW(CreateUnorderedAccessView,ID3D11UnorderedAccessView,D3D11_UNORDERED_ACCESS_VIEW_DESC) VW(CreateRenderTargetView,ID3D11RenderTargetView,D3D11_RENDER_TARGET_VIEW_DESC) VW(CreateDepthStencilView,ID3D11DepthStencilView,D3D11_DEPTH_STENCIL_VIEW_DESC)
#define SH(name,T,OP) DEVFN(name,(ID3D11Device*d,const void*c,SIZE_T n,ID3D11ClassLinkage*k,T**o),){HRESULT hr=o##name(d,c,n,k,o);L l;if(MADE(o)){W w;w.raw(c,n);reg(*o,OP,w);}return hr;}
SH(CreateVertexShader,ID3D11VertexShader,SH_VS) SH(CreateHullShader,ID3D11HullShader,SH_HS) SH(CreateDomainShader,ID3D11DomainShader,SH_DS) SH(CreateGeometryShader,ID3D11GeometryShader,SH_GS) SH(CreatePixelShader,ID3D11PixelShader,SH_PS) SH(CreateComputeShader,ID3D11ComputeShader,SH_CS)
DEVFN(CreateInputLayout,(ID3D11Device*d,const D3D11_INPUT_ELEMENT_DESC*e,UINT n,const void*c,SIZE_T cn,ID3D11InputLayout**o),){HRESULT hr=oCreateInputLayout(d,e,n,c,cn,o);L l;if(MADE(o)){W w;w.p(n);for(UINT i=0;i<n;i++){w.raw(e[i].SemanticName,strlen(e[i].SemanticName)+1);w.p(e[i]);}w.raw(c,cn);reg(*o,LAYOUT,w);}return hr;}
#define ST(name,T,D) DEVFN(name,(ID3D11Device*d,const D*e,T**o),){HRESULT hr=o##name(d,e,o);L l;if(MADE(o))id(*o);return hr;}
ST(CreateBlendState,ID3D11BlendState,D3D11_BLEND_DESC) ST(CreateDepthStencilState,ID3D11DepthStencilState,D3D11_DEPTH_STENCIL_DESC) ST(CreateRasterizerState,ID3D11RasterizerState,D3D11_RASTERIZER_DESC) ST(CreateSamplerState,ID3D11SamplerState,D3D11_SAMPLER_DESC)
HRESULT(WINAPI*oCreateDeferredContext)(ID3D11Device*,UINT,ID3D11DeviceContext**);HRESULT WINAPI hCreateDeferredContext(ID3D11Device*d,UINT f,ID3D11DeviceContext**o){unsup[1]++;return oCreateDeferredContext(d,f,o);}
// ---- commands of one frame
typedef ID3D11DeviceContext C;
void again();
// The runtime swaps its own draw entries while it runs, which drops our hooks: put them back after every call.
struct Again{ID3D11DeviceContext*c;~Again(){if(rec&&c==ctx)again();}};u32 swaps=0;
#define REC Again again_{c};if(rec&&c==ctx)
#define CTX(name,args) void(WINAPI*o##name)args;void WINAPI h##name args
#define STAGE(X,n,T) \
CTX(X##SetShader,(C*c,T*s,ID3D11ClassInstance*const*i,UINT k)){REC{L l;W w;w.p((u32)n).p(idX(s));emit(S_SHADER,w.b);}o##X##SetShader(c,s,i,k);}\
CTX(X##SetConstantBuffers,(C*c,UINT a,UINT k,ID3D11Buffer*const*b)){REC{L l;W w;w.p((u32)n).p(a).p(k);for(UINT i=0;i<k;i++)w.p(b?id(b[i]):0u);w.p(0u);emit(S_CB,w.b);}o##X##SetConstantBuffers(c,a,k,b);}\
CTX(X##SetConstantBuffers1,(ID3D11DeviceContext1*c1,UINT a,UINT k,ID3D11Buffer*const*b,const UINT*f,const UINT*m)){C*c=(C*)c1;REC{L l;W w;w.p((u32)n).p(a).p(k);for(UINT i=0;i<k;i++)w.p(b?id(b[i]):0u);w.p(f&&m?1u:0u);if(f&&m)for(UINT i=0;i<k;i++)w.p(f[i]).p(m[i]);emit(S_CB,w.b);}o##X##SetConstantBuffers1(c1,a,k,b,f,m);}\
CTX(X##SetShaderResources,(C*c,UINT a,UINT k,ID3D11ShaderResourceView*const*b)){REC{L l;W w;w.p((u32)n).p(a).p(k);for(UINT i=0;i<k;i++)w.p(b?id(b[i]):0u);emit(S_SRV,w.b);}o##X##SetShaderResources(c,a,k,b);}\
CTX(X##SetSamplers,(C*c,UINT a,UINT k,ID3D11SamplerState*const*b)){REC{L l;W w;w.p((u32)n).p(a).p(k);for(UINT i=0;i<k;i++)w.p(b?id(b[i]):0u);emit(S_SAMP,w.b);}o##X##SetSamplers(c,a,k,b);}
STAGE(VS,0,ID3D11VertexShader) STAGE(HS,1,ID3D11HullShader) STAGE(DS,2,ID3D11DomainShader) STAGE(GS,3,ID3D11GeometryShader) STAGE(PS,4,ID3D11PixelShader) STAGE(CS,5,ID3D11ComputeShader)
CTX(IASetInputLayout,(C*c,ID3D11InputLayout*x)){REC{L l;W w;w.p(idX(x));emit(S_LAYOUT,w.b);}oIASetInputLayout(c,x);}
CTX(IASetVertexBuffers,(C*c,UINT a,UINT k,ID3D11Buffer*const*b,const UINT*s,const UINT*f)){REC{L l;W w;w.p(a).p(k);for(UINT i=0;i<k;i++)w.p(b?id(b[i]):0u).p(s?s[i]:0u).p(f?f[i]:0u);emit(S_VB,w.b);}oIASetVertexBuffers(c,a,k,b,s,f);}
CTX(IASetIndexBuffer,(C*c,ID3D11Buffer*b,DXGI_FORMAT f,UINT o)){REC{L l;W w;w.p(id(b)).p((u32)f).p(o);emit(S_IB,w.b);}oIASetIndexBuffer(c,b,f,o);}
CTX(IASetPrimitiveTopology,(C*c,D3D11_PRIMITIVE_TOPOLOGY t)){REC{L l;W w;w.p((u32)t);emit(S_PT,w.b);}oIASetPrimitiveTopology(c,t);}
void om(UINT n,ID3D11RenderTargetView*const*r,ID3D11DepthStencilView*d,UINT a,UINT k,ID3D11UnorderedAccessView*const*u,const UINT*cnt){W w;w.p(n);if(n!=~0u){for(UINT i=0;i<n;i++)w.p(r?id(r[i]):0u);w.p(id(d));}w.p(a).p(k);if(k!=~0u)for(UINT i=0;i<k;i++)w.p(u?id(u[i]):0u).p(cnt?cnt[i]:~0u);emit(S_OM,w.b);}
CTX(OMSetRenderTargets,(C*c,UINT n,ID3D11RenderTargetView*const*r,ID3D11DepthStencilView*d)){REC{L l;om(n,r,d,0,0,0,0);}oOMSetRenderTargets(c,n,r,d);}
CTX(OMSetRenderTargetsAndUnorderedAccessViews,(C*c,UINT n,ID3D11RenderTargetView*const*r,ID3D11DepthStencilView*d,UINT a,UINT k,ID3D11UnorderedAccessView*const*u,const UINT*t)){REC{L l;om(n,r,d,a,k,u,t);}oOMSetRenderTargetsAndUnorderedAccessViews(c,n,r,d,a,k,u,t);}
CTX(OMSetBlendState,(C*c,ID3D11BlendState*b,const FLOAT*f,UINT m)){REC{L l;float q[4]={1,1,1,1};if(f)memcpy(q,f,16);W w;w.p(id(b)).p(q).p(m);emit(S_BLEND,w.b);}oOMSetBlendState(c,b,f,m);}
CTX(OMSetDepthStencilState,(C*c,ID3D11DepthStencilState*b,UINT r)){REC{L l;W w;w.p(id(b)).p(r);emit(S_DSS,w.b);}oOMSetDepthStencilState(c,b,r);}
CTX(RSSetState,(C*c,ID3D11RasterizerState*b)){REC{L l;W w;w.p(id(b));emit(S_RS,w.b);}oRSSetState(c,b);}
CTX(RSSetViewports,(C*c,UINT n,const D3D11_VIEWPORT*v)){REC{L l;W w;w.p(n);for(UINT i=0;i<n;i++)w.p(v[i]);emit(S_VP,w.b);}oRSSetViewports(c,n,v);}
CTX(RSSetScissorRects,(C*c,UINT n,const D3D11_RECT*v)){REC{L l;W w;w.p(n);for(UINT i=0;i<n;i++)w.p(v[i]);emit(S_SCISSOR,w.b);}oRSSetScissorRects(c,n,v);}
CTX(CSSetUnorderedAccessViews,(C*c,UINT a,UINT k,ID3D11UnorderedAccessView*const*u,const UINT*t)){REC{L l;W w;w.p(a).p(k);for(UINT i=0;i<k;i++)w.p(u?id(u[i]):0u).p(t?t[i]:~0u);emit(S_CSUAV,w.b);}oCSSetUnorderedAccessViews(c,a,k,u,t);}
CTX(Draw,(C*c,UINT a,UINT b)){REC{L l;W w;w.p(a).p(b);emit(DRAW,w.b);}oDraw(c,a,b);}
CTX(DrawIndexed,(C*c,UINT a,UINT b,INT e)){REC{L l;W w;w.p(a).p(b).p(e);emit(DRAWI,w.b);}oDrawIndexed(c,a,b,e);}
CTX(DrawIndexedInstanced,(C*c,UINT a,UINT b,UINT s,INT e,UINT f)){REC{L l;W w;w.p(a).p(b).p(s).p(e).p(f);emit(DRAWIN,w.b);}oDrawIndexedInstanced(c,a,b,s,e,f);}
CTX(DrawInstanced,(C*c,UINT a,UINT b,UINT s,UINT e)){REC{L l;W w;w.p(a).p(b).p(s).p(e);emit(DRAWN,w.b);}oDrawInstanced(c,a,b,s,e);}
CTX(DrawIndexedInstancedIndirect,(C*c,ID3D11Buffer*b,UINT o)){REC{L l;W w;w.p(id(b)).p(o);emit(DRAWIIND,w.b);}oDrawIndexedInstancedIndirect(c,b,o);}
CTX(DrawInstancedIndirect,(C*c,ID3D11Buffer*b,UINT o)){REC{L l;W w;w.p(id(b)).p(o);emit(DRAWIND,w.b);}oDrawInstancedIndirect(c,b,o);}
CTX(DrawAuto,(C*c)){REC unsup[2]++;oDrawAuto(c);}
CTX(Dispatch,(C*c,UINT x,UINT y,UINT z)){REC{L l;W w;w.p(x).p(y).p(z);emit(DISP,w.b);}oDispatch(c,x,y,z);}
CTX(DispatchIndirect,(C*c,ID3D11Buffer*b,UINT o)){REC{L l;W w;w.p(id(b)).p(o);emit(DISPIND,w.b);}oDispatchIndirect(c,b,o);}
CTX(CopyResource,(C*c,ID3D11Resource*d,ID3D11Resource*s)){REC{L l;W w;w.p(idR(d)).p(idR(s));emit(COPY,w.b);}oCopyResource(c,d,s);}
void cps(ID3D11Resource*d,UINT ds,UINT x,UINT y,UINT z,ID3D11Resource*s,UINT ss,const D3D11_BOX*b){W w;w.p(idR(d)).p(ds).p(x).p(y).p(z).p(idR(s)).p(ss).p(b?1u:0u);if(b)w.p(*b);emit(COPYSUB,w.b);}
CTX(CopySubresourceRegion,(C*c,ID3D11Resource*d,UINT ds,UINT x,UINT y,UINT z,ID3D11Resource*s,UINT ss,const D3D11_BOX*b)){REC{L l;cps(d,ds,x,y,z,s,ss,b);}oCopySubresourceRegion(c,d,ds,x,y,z,s,ss,b);}
CTX(CopySubresourceRegion1,(ID3D11DeviceContext1*c1,ID3D11Resource*d,UINT ds,UINT x,UINT y,UINT z,ID3D11Resource*s,UINT ss,const D3D11_BOX*b,UINT f)){C*c=(C*)c1;REC{L l;cps(d,ds,x,y,z,s,ss,b);}oCopySubresourceRegion1(c1,d,ds,x,y,z,s,ss,b,f);}
void upd(ID3D11Resource*d,UINT s,const D3D11_BOX*b,const void*p,UINT rp,UINT dp){Shape h=shape(d);u32 row,rows,sl;subSize(h,s,row,rows,sl);if(b){u32 side=1,k=h.buffer?1:fmtBytes(h.fmt,side);row=(b->right-b->left+side-1)/side*k;rows=h.buffer?1:(b->bottom-b->top+side-1)/side;sl=h.buffer?1:b->back-b->front;}
 W w;w.p(idR(d)).p(s).p(b?1u:0u);if(b)w.p(*b);w.p(row).p(rows).p(sl);for(u32 z=0;z<sl;z++)for(u32 y=0;y<rows;y++)w.b.append((const char*)p+(u64)z*dp+(u64)y*rp,row);emit(UPDATE,w.b);}
CTX(UpdateSubresource,(C*c,ID3D11Resource*d,UINT s,const D3D11_BOX*b,const void*p,UINT rp,UINT dp)){REC{L l;upd(d,s,b,p,rp,dp);}oUpdateSubresource(c,d,s,b,p,rp,dp);}
CTX(UpdateSubresource1,(ID3D11DeviceContext1*c1,ID3D11Resource*d,UINT s,const D3D11_BOX*b,const void*p,UINT rp,UINT dp,UINT f)){C*c=(C*)c1;REC{L l;upd(d,s,b,p,rp,dp);}oUpdateSubresource1(c1,d,s,b,p,rp,dp,f);}
CTX(ClearRenderTargetView,(C*c,ID3D11RenderTargetView*v,const FLOAT*f)){REC{L l;W w;w.p(id(v)).p(*(float(*)[4])f);emit(CLEARRT,w.b);}oClearRenderTargetView(c,v,f);}
CTX(ClearDepthStencilView,(C*c,ID3D11DepthStencilView*v,UINT f,FLOAT d,UINT8 s)){REC{L l;W w;w.p(id(v)).p(f).p(d).p((u32)s);emit(CLEARDS,w.b);}oClearDepthStencilView(c,v,f,d,s);}
CTX(ClearUnorderedAccessViewUint,(C*c,ID3D11UnorderedAccessView*v,const UINT*f)){REC{L l;W w;w.p(id(v)).p(*(UINT(*)[4])f);emit(CLEARUU,w.b);}oClearUnorderedAccessViewUint(c,v,f);}
CTX(ClearUnorderedAccessViewFloat,(C*c,ID3D11UnorderedAccessView*v,const FLOAT*f)){REC{L l;W w;w.p(id(v)).p(*(float(*)[4])f);emit(CLEARUF,w.b);}oClearUnorderedAccessViewFloat(c,v,f);}
CTX(GenerateMips,(C*c,ID3D11ShaderResourceView*v)){REC{L l;W w;w.p(id(v));emit(MIPS,w.b);}oGenerateMips(c,v);}
CTX(ResolveSubresource,(C*c,ID3D11Resource*d,UINT ds,ID3D11Resource*s,UINT ss,DXGI_FORMAT f)){REC{L l;W w;w.p(idR(d)).p(ds).p(idR(s)).p(ss).p((u32)f);emit(RESOLVE,w.b);}oResolveSubresource(c,d,ds,s,ss,f);}
CTX(CopyStructureCount,(C*c,ID3D11Buffer*b,UINT o,ID3D11UnorderedAccessView*v)){REC{L l;W w;w.p(id(b)).p(o).p(id(v));emit(COPYCOUNT,w.b);}oCopyStructureCount(c,b,o,v);}
CTX(ClearState,(C*c)){REC{L l;emit(CLEARSTATE,"");}oClearState(c);}
CTX(ExecuteCommandList,(C*c,ID3D11CommandList*x,WINBOOL r)){REC unsup[3]++;oExecuteCommandList(c,x,r);}
struct Mp{D3D11_MAPPED_SUBRESOURCE m;D3D11_MAP t;};std::unordered_map<u64,Mp>maps;
struct Now{void*p;UINT type;u32 id;u64 n;};std::map<std::pair<u64,u32>,Now>nowMapped;SRWLOCK nml=SRWLOCK_INIT;
HRESULT(WINAPI*oMap)(C*,ID3D11Resource*,UINT,D3D11_MAP,UINT,D3D11_MAPPED_SUBRESOURCE*);HRESULT WINAPI hMap(C*c,ID3D11Resource*r,UINT s,D3D11_MAP t,UINT f,D3D11_MAPPED_SUBRESOURCE*m){HRESULT hr=oMap(c,r,s,t,f,m);if(hr==S_OK&&m){AcquireSRWLockExclusive(&nml);nowMapped[{(u64)r,s}]={m->pData,(UINT)t,0,m->DepthPitch};ReleaseSRWLockExclusive(&nml);}REC if(hr==S_OK&&m&&t!=D3D11_MAP_READ){L l;maps[(u64)r*31+s]={*m,t};}return hr;}
CTX(Unmap,(C*c,ID3D11Resource*r,UINT s)){AcquireSRWLockExclusive(&nml);nowMapped.erase({(u64)r,s});ReleaseSRWLockExclusive(&nml);REC{L l;auto i=maps.find((u64)r*31+s);if(i!=maps.end()){Shape h=shape(r);data(idR(r),h,s,(const char*)i->second.m.pData,h.buffer?h.w:i->second.m.RowPitch,i->second.m.DepthPitch,(u32)i->second.t);maps.erase(i);}}oUnmap(c,r,s);}
void patch(void**slot,void*hook,void**old){if(*slot==hook)return;DWORD o;VirtualProtect(slot,8,PAGE_EXECUTE_READWRITE,&o);*old=*slot;*slot=hook;swaps++;VirtualProtect(slot,8,o,&o);}
#define P(v,name) patch((void**)&(v)->lpVtbl->name,(void*)h##name,(void**)&o##name)
void hookCtx(C*c){static ID3D11DeviceContext1*c1=0;if(!c1)c->lpVtbl->QueryInterface(c,IID_ID3D11DeviceContext1,(void**)&c1);
#define PS5(X) P(c,X##SetShader);P(c,X##SetConstantBuffers);P(c,X##SetShaderResources);P(c,X##SetSamplers);if(c1)P(c1,X##SetConstantBuffers1);
 PS5(VS)PS5(HS)PS5(DS)PS5(GS)PS5(PS)PS5(CS)
 P(c,IASetInputLayout);P(c,IASetVertexBuffers);P(c,IASetIndexBuffer);P(c,IASetPrimitiveTopology);P(c,OMSetRenderTargets);P(c,OMSetRenderTargetsAndUnorderedAccessViews);P(c,OMSetBlendState);P(c,OMSetDepthStencilState);P(c,RSSetState);P(c,RSSetViewports);P(c,RSSetScissorRects);P(c,CSSetUnorderedAccessViews);
 P(c,Draw);P(c,DrawIndexed);P(c,DrawIndexedInstanced);P(c,DrawInstanced);P(c,DrawIndexedInstancedIndirect);P(c,DrawInstancedIndirect);P(c,DrawAuto);P(c,Dispatch);P(c,DispatchIndirect);P(c,CopyResource);P(c,CopySubresourceRegion);P(c,UpdateSubresource);if(c1){P(c1,CopySubresourceRegion1);P(c1,UpdateSubresource1);}
 P(c,ClearRenderTargetView);P(c,ClearDepthStencilView);P(c,ClearUnorderedAccessViewUint);P(c,ClearUnorderedAccessViewFloat);P(c,GenerateMips);P(c,ResolveSubresource);P(c,CopyStructureCount);P(c,ClearState);P(c,ExecuteCommandList);P(c,Map);P(c,Unmap);}
void again(){C*c=ctx;hookCtx(c);}
// ---- saving
ID3D11Resource*staging(ID3D11Resource*r,const Shape&s){D3D11_RESOURCE_DIMENSION t;r->lpVtbl->GetType(r,&t);ID3D11Resource*o=0;
#define STG(d) d.Usage=D3D11_USAGE_STAGING;d.BindFlags=0;d.CPUAccessFlags=D3D11_CPU_ACCESS_READ;d.MiscFlags=0
 if(s.buffer){D3D11_BUFFER_DESC d;((ID3D11Buffer*)r)->lpVtbl->GetDesc((ID3D11Buffer*)r,&d);STG(d);d.StructureByteStride=0;oCreateBuffer(dev,&d,0,(ID3D11Buffer**)&o);}
 else if(t==D3D11_RESOURCE_DIMENSION_TEXTURE1D){D3D11_TEXTURE1D_DESC d;((ID3D11Texture1D*)r)->lpVtbl->GetDesc((ID3D11Texture1D*)r,&d);STG(d);oCreateTexture1D(dev,&d,0,(ID3D11Texture1D**)&o);}
 else if(t==D3D11_RESOURCE_DIMENSION_TEXTURE2D){D3D11_TEXTURE2D_DESC d;((ID3D11Texture2D*)r)->lpVtbl->GetDesc((ID3D11Texture2D*)r,&d);STG(d);oCreateTexture2D(dev,&d,0,(ID3D11Texture2D**)&o);}
 else{D3D11_TEXTURE3D_DESC d;((ID3D11Texture3D*)r)->lpVtbl->GetDesc((ID3D11Texture3D*)r,&d);STG(d);oCreateTexture3D(dev,&d,0,(ID3D11Texture3D**)&o);}return o;}
u64 total=0;u32 saved=0,skipped=0;
void save(u32 seq,ID3D11Resource*r){Shape s=shape(r);u32 side;if(s.samples>1||(!s.buffer&&!fmtBytes(s.fmt,side))){skipped++;LOG("skip %u fmt %u samples %u\n",seq,s.fmt,s.samples);return;}ID3D11Resource*g=staging(r,s);if(!g){skipped++;LOG("no staging %u fmt %u %ux%u\n",seq,s.fmt,s.w,s.h);return;}oCopyResource(ctx,g,r);
 for(u32 k=0;k<s.mips*s.layers;k++){D3D11_MAPPED_SUBRESOURCE m;if(oMap(ctx,g,k,D3D11_MAP_READ,0,&m)==S_OK){data(seq,s,k,(const char*)m.pData,s.buffer?s.w:m.RowPitch,m.DepthPitch,0);u32 a,b,c;subSize(s,k,a,b,c);total+=(u64)a*b*c;oUnmap(ctx,g,k);}else LOG("no map %u\n",seq);}g->lpVtbl->Release(g);saved++;}
#define REL(a) for(auto x:a)if(x)x->lpVtbl->Release(x)
template<class T>void stage(u32 n,T*sh,void(WINAPI*cb)(C*,UINT,UINT,ID3D11Buffer**),void(WINAPI*sr)(C*,UINT,UINT,ID3D11ShaderResourceView**),void(WINAPI*sm)(C*,UINT,UINT,ID3D11SamplerState**)){{W w;w.p(n).p(idX(sh));emit(S_SHADER,w.b);if(sh)((IUnknown*)sh)->lpVtbl->Release((IUnknown*)sh);}
 {ID3D11Buffer*b[14]={};cb(ctx,0,14,b);W w;w.p(n).p(0u).p(14u);for(auto x:b)w.p(id(x));w.p(0u);emit(S_CB,w.b);REL(b);}{ID3D11ShaderResourceView*b[128]={};sr(ctx,0,128,b);W w;w.p(n).p(0u).p(128u);for(auto x:b)w.p(id(x));emit(S_SRV,w.b);REL(b);}{ID3D11SamplerState*b[16]={};sm(ctx,0,16,b);W w;w.p(n).p(0u).p(16u);for(auto x:b)w.p(id(x));emit(S_SAMP,w.b);REL(b);}}
void state(){auto v=ctx->lpVtbl;C*c=ctx;
#define GS5(X,n,T) {T*s=0;v->X##GetShader(c,&s,0,0);stage(n,s,v->X##GetConstantBuffers,v->X##GetShaderResources,v->X##GetSamplers);}
 GS5(VS,0,ID3D11VertexShader)GS5(HS,1,ID3D11HullShader)GS5(DS,2,ID3D11DomainShader)GS5(GS,3,ID3D11GeometryShader)GS5(PS,4,ID3D11PixelShader)GS5(CS,5,ID3D11ComputeShader)
 {ID3D11InputLayout*x=0;v->IAGetInputLayout(c,&x);W w;w.p(idX(x));emit(S_LAYOUT,w.b);if(x)x->lpVtbl->Release(x);}
 {ID3D11Buffer*b[32]={};UINT s[32],o[32];v->IAGetVertexBuffers(c,0,32,b,s,o);W w;w.p(0u).p(32u);for(int i=0;i<32;i++)w.p(id(b[i])).p(s[i]).p(o[i]);emit(S_VB,w.b);REL(b);}
 {ID3D11Buffer*b=0;DXGI_FORMAT f;UINT o;v->IAGetIndexBuffer(c,&b,&f,&o);W w;w.p(id(b)).p((u32)f).p(o);emit(S_IB,w.b);if(b)b->lpVtbl->Release(b);}
 {D3D11_PRIMITIVE_TOPOLOGY t;v->IAGetPrimitiveTopology(c,&t);W w;w.p((u32)t);emit(S_PT,w.b);}
 {ID3D11RenderTargetView*r[8]={};ID3D11DepthStencilView*d=0;v->OMGetRenderTargets(c,8,r,&d);om(8,r,d,0,0,0,0);REL(r);if(d)d->lpVtbl->Release(d);}
 {ID3D11BlendState*b=0;float f[4];UINT m;v->OMGetBlendState(c,&b,f,&m);W w;w.p(id(b)).p(f).p(m);emit(S_BLEND,w.b);if(b)b->lpVtbl->Release(b);}
 {ID3D11DepthStencilState*b=0;UINT m;v->OMGetDepthStencilState(c,&b,&m);W w;w.p(id(b)).p(m);emit(S_DSS,w.b);if(b)b->lpVtbl->Release(b);}
 {ID3D11RasterizerState*b=0;v->RSGetState(c,&b);W w;w.p(id(b));emit(S_RS,w.b);if(b)b->lpVtbl->Release(b);}
 {D3D11_VIEWPORT p[16];UINT n=16;v->RSGetViewports(c,&n,p);W w;w.p(n);for(UINT i=0;i<n;i++)w.p(p[i]);emit(S_VP,w.b);}{D3D11_RECT p[16];UINT n=16;v->RSGetScissorRects(c,&n,p);W w;w.p(n);for(UINT i=0;i<n;i++)w.p(p[i]);emit(S_SCISSOR,w.b);}
 {ID3D11UnorderedAccessView*u[8]={};v->CSGetUnorderedAccessViews(c,0,8,u);W w;w.p(0u).p(8u);for(auto x:u)w.p(id(x)).p(~0u);emit(S_CSUAV,w.b);REL(u);}}
static const GUID kSC2={0xa8be2ac4,0x199f,0x4946,{0xb3,0x31,0x79,0x59,0x9f,0xb9,0x8d,0xe7}};
#include "layer.h"
void bump(IDXGISwapChain*s){ // called at a Present
 if(!rec&&WaitForSingleObject(evSnap,0)==0){L l;ULONGLONG t=GetTickCount64();if(s->lpVtbl->GetDevice(s,IID_ID3D11Device,(void**)&dev)!=S_OK){LOG("not D3D11\n");SetEvent(evDone);return;}dev->lpVtbl->GetImmediateContext(dev,&ctx);hookCtx(ctx);
  char p[300];sprintf(p,"%s\\capture.bin",dir);out=fopen(p,"wb");setvbuf(out,0,_IOFBF,8<<20);ID3D11Texture2D*bb=0;s->lpVtbl->GetBuffer(s,0,IID_ID3D11Texture2D,(void**)&bb);if(bb){idR((ID3D11Resource*)bb);bb->lpVtbl->Release(bb);}
  // things found only through the pipeline's state are registered before the list is written
  FILE*real=out;{char q[300];sprintf(q,"%s\\scratch.bin",dir);out=fopen(q,"wb");state();fclose(out);remove(q);}out=real;u32 cnt[64]={};size_t top=objs.size();for(u32 i=1;i<top;i++)if(objs[i].alive){W e;e.p(i);e.b+=objs[i].b;emit(objs[i].op,e.b);cnt[objs[i].op]++;}
  for(u32 i=1;i<top;i++)if(objs[i].alive&&objs[i].op>=BUF&&objs[i].op<=TEX3)save(i,(ID3D11Resource*)objs[i].p);
  LOG("made ever %zu; alive: buffers %u, textures %u, views %u, shaders %u, layouts %u, states %u; saved %u resources, %llu MB, skipped %u, %llu ms\n",top-1,cnt[BUF],cnt[TEX1]+cnt[TEX2]+cnt[TEX3],cnt[SRV]+cnt[UAV]+cnt[RTV]+cnt[DSV],cnt[SH_VS]+cnt[SH_HS]+cnt[SH_DS]+cnt[SH_GS]+cnt[SH_PS]+cnt[SH_CS],cnt[LAYOUT],cnt[BLEND]+cnt[DSS]+cnt[RASTER]+cnt[SAMPLER],saved,total>>20,skipped,GetTickCount64()-t);
  emit(FRAME,"");state();rec=true;return;}
 if(rec){L l;rec=false;emit(ENDFRAME,"");ID3D11Texture2D*bb=0;s->lpVtbl->GetBuffer(s,0,IID_ID3D11Texture2D,(void**)&bb);u32 q=idR((ID3D11Resource*)bb);Shape h=shape((ID3D11Resource*)bb);W w;w.p(q).p(h);emit(EXPECT,w.b);save(q,(ID3D11Resource*)bb);bb->lpVtbl->Release(bb);fclose(out);out=0;LOG("hooks put back %u times\n",swaps);LOG("frame saved; unsupported: old shaders %u, deferred contexts %u, drawauto %u, command lists %u\n",unsup[0],unsup[1],unsup[2],unsup[3]);SetEvent(evDone);}}
HANDLE(WINAPI*oLat)(void*)=0;HANDLE latHandle(HANDLE);HANDLE WINAPI hLat(void*s){return latHandle(oLat(s));}
HRESULT(WINAPI*oPresent)(IDXGISwapChain*,UINT,UINT);HRESULT WINAPI hPresent(IDXGISwapChain*s,UINT a,UINT f){if(!(f&DXGI_PRESENT_TEST)&&!inside){frames++;{static C*c0=0;if(!c0){ID3D11Device*d0=0;s->lpVtbl->GetDevice(s,IID_ID3D11Device,(void**)&d0);if(d0){d0->lpVtbl->GetImmediateContext(d0,&c0);d0->lpVtbl->Release(d0);}}if(c0){P(c0,Map);P(c0,Unmap);}}bump(s);if(WaitForSingleObject(evCkpt,0)==0){RtlCaptureContext(&drawCx);if(drawBack())LOG("the drawing thread goes on\n");else checkpoint(s);}}inside++;HRESULT h=oPresent(s,a,f);inside--;return h;}
HRESULT(WINAPI*oPresent1)(IDXGISwapChain1*,UINT,UINT,const DXGI_PRESENT_PARAMETERS*);HRESULT WINAPI hPresent1(IDXGISwapChain1*s,UINT a,UINT f,const DXGI_PRESENT_PARAMETERS*p){if(!(f&DXGI_PRESENT_TEST)&&!inside)bump((IDXGISwapChain*)s);inside++;HRESULT h=oPresent1(s,a,f,p);inside--;return h;}
DWORD WINAPI setup(void*){GetEnvironmentVariableA("REC_DIR",dir,sizeof dir);char p[300];
 HWND w=CreateWindowExA(0,"STATIC","",WS_POPUP,0,0,8,8,0,0,0,0);DXGI_SWAP_CHAIN_DESC sd={};sd.BufferCount=1;sd.BufferDesc.Format=DXGI_FORMAT_R8G8B8A8_UNORM;sd.BufferUsage=DXGI_USAGE_RENDER_TARGET_OUTPUT;sd.OutputWindow=w;sd.SampleDesc.Count=1;sd.Windowed=1;
 ID3D11Device*d=0;C*c=0;IDXGISwapChain*s=0;auto f=(PFN_D3D11_CREATE_DEVICE_AND_SWAP_CHAIN)GetProcAddress(LoadLibraryA("d3d11.dll"),"D3D11CreateDeviceAndSwapChain");HRESULT h=f(0,D3D_DRIVER_TYPE_HARDWARE,0,0,0,0,D3D11_SDK_VERSION,&sd,&s,&d,0,&c);LOG("setup %08lx\n",h);
 if(h==S_OK){P(d,CreateBuffer);P(d,CreateTexture1D);P(d,CreateTexture2D);P(d,CreateTexture3D);P(d,CreateShaderResourceView);P(d,CreateUnorderedAccessView);P(d,CreateRenderTargetView);P(d,CreateDepthStencilView);P(d,CreateInputLayout);P(d,CreateVertexShader);P(d,CreateHullShader);P(d,CreateDomainShader);P(d,CreateGeometryShader);P(d,CreatePixelShader);P(d,CreateComputeShader);P(d,CreateBlendState);P(d,CreateDepthStencilState);P(d,CreateRasterizerState);P(d,CreateSamplerState);P(d,CreateDeferredContext);
  P(s,Present);IDXGISwapChain1*s1=0;s->lpVtbl->QueryInterface(s,IID_IDXGISwapChain1,(void**)&s1);if(s1){P(s1,Present1);s1->lpVtbl->Release(s1);}IDXGISwapChain2*s2=0;s->lpVtbl->QueryInterface(s,kSC2,(void**)&s2);if(s2){patch((void**)&s2->lpVtbl->GetFrameLatencyWaitableObject,(void*)hLat,(void**)&oLat);s2->lpVtbl->Release(s2);}s->lpVtbl->Release(s);c->lpVtbl->Release(c);d->lpVtbl->Release(d);}
 DestroyWindow(w);heapHooks();SetEvent(evReady);if(GetEnvironmentVariableA("REC_RESTORE",p,9))restore(dir);return 0;}
// Windows ends this library before the program's own last steps, which still come through here: so nothing of ours is ever taken apart
extern "C" int __wrap_atexit(void(*)()){return 0;}
BOOL WINAPI DllMain(HINSTANCE h,DWORD r,void*){if(r==DLL_PROCESS_ATTACH){self_=h;DisableThreadLibraryCalls(h);layerInit();InitializeCriticalSection(&cs);char n[80];DWORD p=GetCurrentProcessId();sprintf(n,"Local\\rec-ready-%lu",p);evReady=CreateEventA(0,1,0,n);sprintf(n,"Local\\rec-snap-%lu",p);evSnap=CreateEventA(0,0,0,n);sprintf(n,"Local\\rec-ckpt-%lu",p);evCkpt=CreateEventA(0,0,0,n);sprintf(n,"Local\\rec-done-%lu",p);evDone=CreateEventA(0,1,0,n);CreateThread(0,0,setup,0,0,0);}return 1;}
