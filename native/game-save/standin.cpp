// When a controller in the save is no longer plugged in, the game gets a stand-in that always answers "unplugged".
#define DIRECTINPUT_VERSION 0x0800
#include <windows.h>
#include <dinput.h>
static HRESULT WINAPI gone(void*){return DIERR_UNPLUGGED;}static ULONG WINAPI one(void*){return 1;}
static void*tab[40];struct Fake{void**v;};static HRESULT(WINAPI*real)(void*,const GUID&,void**,void*);
static HRESULT WINAPI make(void*d,const GUID&g,void**o,void*u){HRESULT h=real(d,g,o,u);if(SUCCEEDED(h)||!o)return h;HMODULE a=0,b=0;GetModuleHandleExA(6,(char*)__builtin_return_address(0),&a);GetModuleHandleExA(6,(char*)&make,&b);if(a!=b)return h;*o=new Fake{tab};return S_OK;}
void controllerStandIn(){for(auto&x:tab)x=(void*)gone;tab[1]=tab[2]=(void*)one;auto f=(HRESULT(WINAPI*)(HINSTANCE,DWORD,const GUID&,void**,void*))GetProcAddress(LoadLibraryA("dinput8.dll"),"DirectInput8Create");const GUID g={0xBF798031,0x483A,0x4DA2,{0xAA,0x99,0x5D,0x64,0xED,0x36,0x97,0x00}};void**d=0;if(!f||FAILED(f(GetModuleHandleA(0),0x800,g,(void**)&d,0)))return;void**s=&((void***)d)[0][3];DWORD k;VirtualProtect(s,8,PAGE_READWRITE,&k);*(void**)&real=*s;*s=(void*)make;VirtualProtect(s,8,k,&k);}
