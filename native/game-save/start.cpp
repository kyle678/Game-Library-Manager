// start <layer.dll> <folder> <program> [args]: starts a program with the layer in it (what it does there: README.md).
// start ask <pid>: save and end. start here <pid>: is that program one started this way? (exit code 0: yes)
#include <windows.h>
#include <cstdio>
#include <string>
HANDLE ev(const char*k,DWORD p){char n[80];sprintf(n,"Local\\rec-%s-%lu",k,p);for(int i=0;i<200;i++){HANDLE h=OpenEventA(EVENT_ALL_ACCESS,0,n);if(h)return h;Sleep(50);}return 0;}
int main(int c,char**v){if(c<3)return 2;if(!strcmp(v[1],"here")){char n[80];sprintf(n,"Local\\rec-ckpt-%lu",(DWORD)atoi(v[2]));return OpenEventA(SYNCHRONIZE,0,n)?0:1;}
 if(!strcmp(v[1],"ask")){DWORD p=atoi(v[2]);HANDLE s=ev("ckpt",p),d=ev("done",p);if(!s)return 1;ResetEvent(d);SetEvent(s);printf("%s\n",WaitForSingleObject(d,10000)?"no answer":"answered");return 0;}
 SetEnvironmentVariableA("REC_DIR",v[2]);std::string cmd="\""+std::string(v[3])+"\"";for(int i=4;i<c;i++)cmd+=std::string(" ")+v[i];std::string d=v[3];d=d.substr(0,d.find_last_of("\\/"));STARTUPINFOA si={sizeof si};PROCESS_INFORMATION pi;
 // Windows would hand our output to the program, which then keeps whoever reads it waiting
 HANDLE so=GetStdHandle(STD_OUTPUT_HANDLE);for(DWORD k:{STD_INPUT_HANDLE,STD_OUTPUT_HANDLE,STD_ERROR_HANDLE})SetStdHandle(k,0);bool made=CreateProcessA(0,cmd.data(),0,0,0,CREATE_SUSPENDED,0,d.c_str(),&si,&pi);DWORD why=GetLastError();SetStdHandle(STD_OUTPUT_HANDLE,so);SetLastError(why);
 if(!made){printf("start failed %lu\n",GetLastError());return 1;}
 if(getenv("REC_MOVE"))for(const char*m:{"d3d11.dll","dxgi.dll","d3dcompiler_47.dll","dxcore.dll","ucrtbase.dll","msvcrt.dll"}){HMODULE q=LoadLibraryA(m);MEMORY_BASIC_INFORMATION i;if(q)printf("%s place blocked: %s\n",m,VirtualAllocEx(pi.hProcess,q,65536,MEM_RESERVE,PAGE_NOACCESS)?"yes":"no");}
 if(getenv("REC_FIRST")){ // our file becomes the program's first import, so it starts before every other part
  typedef LONG(NTAPI*Q)(HANDLE,int,void*,ULONG,ULONG*);ULONG_PTR b[6];((Q)GetProcAddress(GetModuleHandleA("ntdll"),"NtQueryInformationProcess"))(pi.hProcess,0,b,48,0);char*img;ReadProcessMemory(pi.hProcess,(char*)b[1]+16,&img,8,0);IMAGE_DOS_HEADER dh;IMAGE_NT_HEADERS64 h;ReadProcessMemory(pi.hProcess,img,&dh,sizeof dh,0);ReadProcessMemory(pi.hProcess,img+dh.e_lfanew,&h,sizeof h,0);auto&d=h.OptionalHeader.DataDirectory[1];
  DWORD need=d.Size+20+400;char*at=0;for(char*q=img+((h.OptionalHeader.SizeOfImage+0xffff)&~0xffffull);!at&&q<img+0x70000000;q+=0x10000)at=(char*)VirtualAllocEx(pi.hProcess,q,need,MEM_RESERVE|MEM_COMMIT,PAGE_READWRITE);std::string z(need,0);DWORD rva=at-img;strcpy(&z[d.Size+20+40],v[1]);ULONG_PTR th=0x8000000000000001ull;memcpy(&z[d.Size+20],&th,8);memcpy(&z[d.Size+20+16],&th,8);
  auto me=(IMAGE_IMPORT_DESCRIPTOR*)&z[0];me->OriginalFirstThunk=rva+d.Size+20;me->FirstThunk=rva+d.Size+36;me->Name=rva+d.Size+60;ReadProcessMemory(pi.hProcess,img+d.VirtualAddress,&z[20],d.Size,0);WriteProcessMemory(pi.hProcess,at,z.data(),need,0);d.VirtualAddress=rva;d.Size+=20;h.OptionalHeader.DataDirectory[11]={0,0};DWORD o;VirtualProtectEx(pi.hProcess,img+dh.e_lfanew,sizeof h,PAGE_READWRITE,&o);bool ok=WriteProcessMemory(pi.hProcess,img+dh.e_lfanew,&h,sizeof h,0);VirtualProtectEx(pi.hProcess,img+dh.e_lfanew,sizeof h,o,&o);ResumeThread(pi.hThread);HANDLE r=ev("ready",pi.dwProcessId);DWORD k=r?WaitForSingleObject(r,15000):1;printf("pid %lu layer first %s\n",pi.dwProcessId,ok&&!k?"ready":"NOT READY");return k;}
 if(!strcmp(v[1],"never"))return 0;
 size_t n=strlen(v[1])+1;void*m=VirtualAllocEx(pi.hProcess,0,n,MEM_COMMIT,PAGE_READWRITE);WriteProcessMemory(pi.hProcess,m,v[1],n,0);HANDLE t=CreateRemoteThread(pi.hProcess,0,0,(LPTHREAD_START_ROUTINE)GetProcAddress(GetModuleHandleA("kernel32"),"LoadLibraryA"),m,0,0);WaitForSingleObject(t,15000);
 HANDLE r=ev("ready",pi.dwProcessId);DWORD k=r?WaitForSingleObject(r,15000):1;if(!getenv("REC_RESTORE"))ResumeThread(pi.hThread);printf("pid %lu recorder %s\n",pi.dwProcessId,k?"NOT READY":"ready");return k;}
