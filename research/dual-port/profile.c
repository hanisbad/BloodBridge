// In diagnostic builds only, write one buffered record per complete group
// of 32 calls. Times are raw QueryPerformanceCounter ticks, per host.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <stdint.h>

void bb_mark(uint32_t n) {
    static LARGE_INTEGER zero, clock, hz;
    static int64_t times[6];
    static unsigned counter;
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    if (n>0 && n<=6) times[n-1]+=now.QuadPart-clock.QuadPart;
    clock=now;
    if (n!=6 || (++counter%32)) return;
    QueryPerformanceFrequency(&hz);
    wchar_t path[1024];
    if (!GetEnvironmentVariableW(L"BLOODBRIDGE_DATA_DIR",path,900)) return;
    CreateDirectoryW(path,NULL);
    wchar_t file[1120];
    swprintf(file,1120,L"%ls\\timing-%lu.csv",path,GetCurrentProcessId());
    FILE *out=_wfopen(file,L"a");
    if (!out) return;
    fprintf(out,"%u,%lld",counter,hz.QuadPart);
    for(int i=0;i<6;i++) {
        fprintf(out,",%lld",(long long)times[i]);
        times[i]=0;
    }
    fputc('\n',out);
    fclose(out);
}
